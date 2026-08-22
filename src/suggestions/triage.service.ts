import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq, inArray } from 'drizzle-orm';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { VercelAiService } from '../ai';
import { mergeBedrockGatewayProviderOptions } from '../ai/ai-gateway-provider';
import { DrizzleService } from '../database/drizzle.service';
import { taskSuggestions } from '../database/schema';
import { LinearApiService } from '../linear/linear-api.service';
import { GatewayMemoryClient } from '../common';
import { DEFAULT_MODEL } from '../common/constants';

// Zod schema for structured output
const TriageResultSchema = z.object({
  suggestionId: z.string(),
  tier: z.enum(['critical', 'should-do', 'nice-to-have']),
  reason: z.string(),
  score: z.number().min(0).max(1),
});

export type TriageTier = 'critical' | 'should-do' | 'nice-to-have';

export interface TriageResult {
  suggestionId: string;
  tier: TriageTier;
  reason: string;
  score: number; // 0-1 urgency/impact composite
}

interface SprintContext {
  daysRemaining: number;
  openIssueCount: number;
  inProgressCount: number;
}

interface DecisionContext {
  id: string;
  title: string;
  status: string;
  hasLinkedTask: boolean;
}

@Injectable()
export class TriageService {
  private readonly logger = new Logger(TriageService.name);
  private readonly gatewayUrl: string;
  private readonly serviceKey: string;

  constructor(
    private readonly aiService: VercelAiService,
    private readonly drizzle: DrizzleService,
    private readonly linearApi: LinearApiService,
    private readonly configService: ConfigService,
    private readonly gatewayMemory: GatewayMemoryClient,
  ) {
    this.gatewayUrl = this.configService.get<string>('API_GATEWAY_URL') ?? '';
    this.serviceKey = this.configService.get<string>('INTERNAL_SERVICE_KEY') ?? '';
  }

  /**
   * Triage a batch of suggestions by urgency/impact.
   * Fetches sprint context + decision context, then uses LLM to rank.
   */
  async triageSuggestions(
    suggestionIds: string[],
    organizationId: string,
  ): Promise<TriageResult[]> {
    if (suggestionIds.length === 0) return [];

    // Fetch suggestion details
    const suggestions = await this.drizzle.db
      .select()
      .from(taskSuggestions)
      .where(inArray(taskSuggestions.id, suggestionIds));

    if (suggestions.length === 0) return [];

    if (!this.aiService.isAvailable()) {
      this.logger.warn('AI service not available, applying rule-based triage');
      return this.ruleBasedTriage(suggestions);
    }

    // Fetch context in parallel (including memory-enriched org priorities)
    const [sprintContext, decisionContext, memoryContext] = await Promise.all([
      this.fetchSprintContext(organizationId),
      this.fetchDecisionContext(organizationId),
      this.gatewayMemory.getMemory({
        userId: suggestions[0]?.createdForUserId ?? '',
        organizationId,
        intentType: 'triage',
      }),
    ]);

    try {
      const results = await this.callTriageAI(
        suggestions,
        sprintContext,
        decisionContext,
        memoryContext.systemPromptAddendum,
      );

      // Persist triage results
      await this.persistTriageResults(results);

      return results;
    } catch (error) {
      this.logger.error('LLM triage failed, falling back to rule-based', error);
      return this.ruleBasedTriage(suggestions);
    }
  }

  private async callTriageAI(
    suggestions: (typeof taskSuggestions.$inferSelect)[],
    sprintContext: SprintContext | null,
    decisionContext: DecisionContext[],
    memoryAddendum?: string,
  ): Promise<TriageResult[]> {
    const systemPrompt = `You are a task triage assistant. Given a list of task suggestions with their context, rank each by urgency and impact into tiers.

## Tiers
- **critical**: Blocks other work, has a deadline within 2 days, linked to an unresolved decision, or explicitly marked urgent. These should be acted on immediately.
- **should-do**: Important but not blocking. Related to active sprint work, medium priority, or has clear business value. Should be done this sprint.
- **nice-to-have**: Low urgency, no deadline pressure, optional improvements. Can wait.

## Scoring
Assign a score from 0.0 to 1.0 representing urgency × impact:
- 0.9-1.0: Urgent + high impact
- 0.6-0.8: Important, clear value
- 0.3-0.5: Moderate, non-blocking
- 0.0-0.2: Low urgency, minor impact

## Guidelines
- Suggestions linked to orphaned decisions (no task yet) should rank higher
- If sprint is ending soon (≤3 days), deprioritize large new tasks
- CREATE_TASK with high confidence + explicit assignment = likely critical/should-do
- UPDATE_TASK suggestions are usually should-do (maintaining existing work)
- Duplicate-flagged suggestions should be nice-to-have (skip)

Return a JSON array of objects with: suggestionId, tier, reason (1 sentence), score`;

    const userPrompt = this.buildTriagePrompt(
      suggestions,
      sprintContext,
      decisionContext,
      memoryAddendum,
    );

    const provider = this.aiService.getGateway();
    if (!provider) {
      return this.ruleBasedTriage(suggestions);
    }

    const { output } = await generateText({
      model: this.aiService.getLanguageModel(DEFAULT_MODEL),
      instructions: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
      output: Output.array({ element: TriageResultSchema }),
      temperature: 0.2,
      providerOptions: mergeBedrockGatewayProviderOptions(),
    });

    if (!output) {
      return this.ruleBasedTriage(suggestions);
    }

    const response = output as unknown as TriageResult[];

    // Normalize results
    return response.map((r: TriageResult) => ({
      suggestionId: r.suggestionId,
      tier: r.tier,
      reason: r.reason || 'No reason provided',
      score: Math.max(0, Math.min(1, r.score ?? 0.5)),
    }));
  }

  private buildTriagePrompt(
    suggestions: (typeof taskSuggestions.$inferSelect)[],
    sprintContext: SprintContext | null,
    decisionContext: DecisionContext[],
    memoryAddendum?: string,
  ): string {
    let prompt = '## Suggestions to Triage\n\n';

    for (const s of suggestions) {
      prompt += `### ${s.id}\n`;
      prompt += `- Type: ${s.type}\n`;
      prompt += `- Title: ${s.title}\n`;
      if (s.suggestedTitle) prompt += `- Task: ${s.suggestedTitle}\n`;
      if (s.suggestedPriority) prompt += `- Priority: ${s.suggestedPriority}\n`;
      prompt += `- Confidence: ${s.confidence}\n`;
      if (s.suggestedDueDate)
        prompt += `- Due: ${s.suggestedDueDate.toISOString().split('T')[0]}\n`;
      if (s.duplicateOf) prompt += `- ⚠️ Duplicate of: ${s.duplicateOf}\n`;
      if (s.suggestedAssigneeName) prompt += `- Assignee: ${s.suggestedAssigneeName}\n`;

      const factors = s.confidenceFactors as Record<string, number> | null;
      if (factors) {
        prompt += `- Confidence factors: explicit=${factors.explicitAssignment ?? 0}, action=${factors.actionLanguageStrength ?? 0}, specificity=${factors.specificity ?? 0}\n`;
      }
      prompt += '\n';
    }

    if (sprintContext) {
      prompt += `## Sprint Context\n`;
      prompt += `- Days remaining: ${sprintContext.daysRemaining}\n`;
      prompt += `- Open issues: ${sprintContext.openIssueCount}\n`;
      prompt += `- In progress: ${sprintContext.inProgressCount}\n\n`;
    }

    if (decisionContext.length > 0) {
      prompt += `## Recent Decisions (unresolved)\n`;
      for (const d of decisionContext.slice(0, 10)) {
        prompt += `- [${d.status}] ${d.title}${d.hasLinkedTask ? ' (has task)' : ' (NO task — orphaned)'}\n`;
      }
      prompt += '\n';
    }

    if (memoryAddendum) {
      prompt += `## Organizational Priority Context\n${memoryAddendum}\n\n`;
    }

    prompt += `Today: ${new Date().toISOString().split('T')[0]}\n`;
    prompt += `\nReturn JSON array of triage results.`;
    return prompt;
  }

  /**
   * Rule-based fallback when AI is unavailable.
   * Uses confidence, priority, and duplicate status.
   */
  private ruleBasedTriage(suggestions: (typeof taskSuggestions.$inferSelect)[]): TriageResult[] {
    return suggestions.map((s) => {
      // Skip duplicates
      if (s.duplicateOf) {
        return {
          suggestionId: s.id,
          tier: 'nice-to-have' as TriageTier,
          reason: 'Flagged as potential duplicate',
          score: 0.1,
        };
      }

      // High confidence + explicit assignment or urgent priority
      const isHighConfidence = s.confidence >= 0.8;
      const isUrgent = s.suggestedPriority === 'URGENT' || s.suggestedPriority === 'HIGH';
      const hasDueDate = !!s.suggestedDueDate;
      const hasAssignee = !!s.suggestedAssigneeName;

      if (isHighConfidence && (isUrgent || (hasDueDate && hasAssignee))) {
        return {
          suggestionId: s.id,
          tier: 'critical' as TriageTier,
          reason: 'High confidence with urgency signals',
          score: 0.9,
        };
      }

      if (isHighConfidence || isUrgent) {
        return {
          suggestionId: s.id,
          tier: 'should-do' as TriageTier,
          reason: isHighConfidence ? 'High confidence action item' : 'Elevated priority',
          score: 0.65,
        };
      }

      return {
        suggestionId: s.id,
        tier: 'nice-to-have' as TriageTier,
        reason: 'Standard confidence, no urgency signals',
        score: 0.3,
      };
    });
  }

  private async persistTriageResults(results: TriageResult[]): Promise<void> {
    const now = new Date();
    await Promise.all(
      results.map((result) =>
        this.drizzle.db
          .update(taskSuggestions)
          .set({
            triageTier: result.tier,
            triageReason: result.reason,
            triageScore: result.score,
            triagedAt: now,
          })
          .where(eq(taskSuggestions.id, result.suggestionId)),
      ),
    );

    this.logger.log(
      `Persisted triage for ${results.length} suggestions: ` +
        `${results.filter((r) => r.tier === 'critical').length} critical, ` +
        `${results.filter((r) => r.tier === 'should-do').length} should-do, ` +
        `${results.filter((r) => r.tier === 'nice-to-have').length} nice-to-have`,
    );
  }

  private async fetchSprintContext(organizationId: string): Promise<SprintContext | null> {
    try {
      const sprint = await this.linearApi.getActiveSprint(organizationId);
      if (!sprint) return null;

      const now = new Date();
      const endDate = new Date(sprint.endsAt);
      const daysRemaining = Math.max(
        0,
        Math.ceil((endDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)),
      );

      return {
        daysRemaining,
        openIssueCount: sprint.openIssueCount ?? 0,
        inProgressCount: sprint.inProgressCount ?? 0,
      };
    } catch (error) {
      this.logger.debug(
        `Could not fetch sprint context: ${error instanceof Error ? error.message : 'Unknown'}`,
      );
      return null;
    }
  }

  private async fetchDecisionContext(organizationId: string): Promise<DecisionContext[]> {
    if (!this.gatewayUrl || !this.serviceKey) return [];

    try {
      const response = await fetch(`${this.gatewayUrl}/api/insights/decisions?status=orphaned`, {
        headers: {
          'x-internal-key': this.serviceKey,
          'x-organization-id': organizationId,
        },
        signal: AbortSignal.timeout(5000),
      });

      if (!response.ok) return [];

      return (await response.json()) as DecisionContext[];
    } catch (error) {
      this.logger.debug(
        `Could not fetch decision context: ${error instanceof Error ? error.message : 'Unknown'}`,
      );
      return [];
    }
  }
}
