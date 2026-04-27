import { Injectable, Logger } from '@nestjs/common';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { VercelAiService } from '../ai/vercel-ai.service';
import { GatewayMemoryClient } from '../common/clients/gateway-memory.client';
import { DrizzleService } from '../database/drizzle.service';
import { taskSuggestions } from '../database/schema/suggestions';
import type { ConfidenceFactors } from '../database/schema/suggestions';

const DEFAULT_MODEL = 'openai/gpt-5.4-mini';

// Zod schema for structured output
const GeneratedTaskSuggestionSchema = z.object({
  suggestedTitle: z.string(),
  suggestedDescription: z.string(),
  suggestedPriority: z.enum(['NONE', 'LOW', 'MEDIUM', 'HIGH', 'URGENT']),
  confidence: z.number().min(0).max(1),
  confidenceFactors: z.object({
    explicitAssignment: z.number().min(0).max(1),
    agreementSignals: z.number().min(0).max(1),
    negationSignals: z.number().min(0).max(1),
    actionLanguageStrength: z.number().min(0).max(1),
    specificity: z.number().min(0).max(1),
  }),
});

interface BuildRecommendation {
  id: string;
  title: string;
  description: string;
  rationale?: string;
  priority: 'critical' | 'high' | 'medium' | 'low';
  supportingFeedbackIds?: string[];
  supportingInsightIds?: string[];
  userQuotes?: Array<{ text: string; source: string }>;
}

interface CreateTaskFromRecommendationDto {
  recommendationId: string;
  organizationId: string;
  userId: string;
}

interface GeneratedTaskSuggestion {
  suggestedTitle: string;
  suggestedDescription: string;
  suggestedPriority: 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
  confidence: number;
  confidenceFactors: ConfidenceFactors;
}

export interface RecommendationEvidenceReference {
  type: 'suggestion' | 'meeting' | 'feedback' | 'insight' | 'recommendation';
  id: string;
  label: string;
  excerpt?: string;
}

export interface RecommendationEvidenceItem {
  id: string;
  title: string;
  description?: string;
  score: number;
  sourceReferences: RecommendationEvidenceReference[];
  createdAt: string;
}

@Injectable()
export class RecommendationTaskService {
  private readonly logger = new Logger(RecommendationTaskService.name);

  constructor(
    private readonly aiService: VercelAiService,
    private readonly gatewayClient: GatewayMemoryClient,
    private readonly drizzle: DrizzleService,
  ) {}

  /**
   * Create a task suggestion from a build recommendation
   */
  async createTaskFromRecommendation(dto: CreateTaskFromRecommendationDto): Promise<string> {
    // Fetch recommendation from gateway
    const recommendation = await this.fetchRecommendation(dto.recommendationId, dto.organizationId);

    if (!recommendation) {
      throw new Error(`Recommendation ${dto.recommendationId} not found`);
    }

    // Generate task suggestion using AI
    const generatedSuggestion = await this.generateTaskSuggestion(recommendation);

    // Create the task suggestion directly in database
    const db = this.drizzle.db;
    const [suggestion] = await db
      .insert(taskSuggestions)
      .values({
        type: 'CREATE_TASK',
        title: generatedSuggestion.suggestedTitle,
        description: `Generated from build recommendation: ${recommendation.title}`,
        suggestedTitle: generatedSuggestion.suggestedTitle,
        suggestedDescription: generatedSuggestion.suggestedDescription,
        suggestedPriority: generatedSuggestion.suggestedPriority,
        confidence: generatedSuggestion.confidence,
        confidenceFactors: generatedSuggestion.confidenceFactors,
        sourceType: 'recommendation',
        sourceContext: JSON.stringify({
          recommendationId: dto.recommendationId,
          supportingFeedbackIds: recommendation.supportingFeedbackIds,
          supportingInsightIds: recommendation.supportingInsightIds,
        }),
        organizationId: dto.organizationId,
        createdForUserId: dto.userId,
        status: 'PENDING',
      })
      .returning();

    const suggestionId = suggestion.id;

    // Notify gateway to link recommendation to task
    await this.linkRecommendationToTask(dto.recommendationId, suggestionId);

    this.logger.log(
      `Created task suggestion ${suggestionId} from recommendation ${dto.recommendationId}`,
    );

    return suggestionId;
  }

  async generateRecommendationEvidence(input: {
    organizationId: string;
    query: string;
    topK: number;
  }): Promise<RecommendationEvidenceItem[]> {
    const normalizedQuery = input.query.trim().toLowerCase();
    const tokens = normalizedQuery
      .split(/[^a-z0-9]+/)
      .map((token) => token.trim())
      .filter((token) => token.length >= 3);

    const rows = await this.drizzle.db
      .select({
        id: taskSuggestions.id,
        title: taskSuggestions.title,
        description: taskSuggestions.description,
        suggestedTitle: taskSuggestions.suggestedTitle,
        suggestedDescription: taskSuggestions.suggestedDescription,
        confidence: taskSuggestions.confidence,
        sourceContext: taskSuggestions.sourceContext,
        sourceMeetingId: taskSuggestions.sourceMeetingId,
        sourceType: taskSuggestions.sourceType,
        createdAt: taskSuggestions.createdAt,
      })
      .from(taskSuggestions)
      .where(
        and(
          eq(taskSuggestions.organizationId, input.organizationId),
          inArray(taskSuggestions.status, ['PENDING', 'APPROVED', 'EXECUTED']),
          or(
            sql`lower(coalesce(${taskSuggestions.title}, '')) like ${`%${normalizedQuery}%`}`,
            sql`lower(coalesce(${taskSuggestions.description}, '')) like ${`%${normalizedQuery}%`}`,
            sql`lower(coalesce(${taskSuggestions.sourceContext}, '')) like ${`%${normalizedQuery}%`}`,
          ),
        ),
      )
      .orderBy(desc(taskSuggestions.createdAt))
      .limit(80);

    const scored = rows
      .map((row) => {
        const searchable = [
          row.title,
          row.description ?? '',
          row.suggestedTitle ?? '',
          row.suggestedDescription ?? '',
          row.sourceContext ?? '',
        ]
          .join('\n')
          .toLowerCase();
        const overlap = tokens.length
          ? tokens.filter((token) => searchable.includes(token)).length / tokens.length
          : 0;
        const confidence = Number(row.confidence ?? 0.5);
        const score = Number((0.7 * overlap + 0.3 * confidence).toFixed(4));
        const sourceReferences = this.buildSourceReferences({
          suggestionId: row.id,
          sourceType: row.sourceType,
          sourceMeetingId: row.sourceMeetingId,
          sourceContext: row.sourceContext,
        });

        return {
          id: row.id,
          title: row.suggestedTitle || row.title,
          description: row.suggestedDescription || row.description || undefined,
          score,
          sourceReferences,
          createdAt: row.createdAt.toISOString(),
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, input.topK);

    return scored;
  }

  synthesizeRecommendationAnswer(input: {
    query: string;
    evidence: RecommendationEvidenceItem[];
  }): { answer: string; sourcesUsed: RecommendationEvidenceReference[] } {
    if (input.evidence.length === 0) {
      return {
        answer:
          'I could not find strong recommendation evidence for that query yet. Can you clarify the product area or timeframe?',
        sourcesUsed: [],
      };
    }

    const top = input.evidence.slice(0, 3);
    const bullets = top
      .map((item, index) => `${index + 1}. ${item.title} (score ${item.score.toFixed(2)})`)
      .join('\n');

    const answer = `Top recommendation evidence for "${input.query}":\n${bullets}`;
    const sourcesUsed = top.flatMap((item) => item.sourceReferences);
    return { answer, sourcesUsed };
  }

  /**
   * Generate task suggestion content using AI
   */
  private async generateTaskSuggestion(
    recommendation: BuildRecommendation,
  ): Promise<GeneratedTaskSuggestion> {
    if (!this.aiService.isAvailable()) {
      // Fallback: generate without AI
      return this.generateFallbackSuggestion(recommendation);
    }

    const systemPrompt = `You are Collabute's enterprise task planning copilot converting a build recommendation into a task suggestion.

The recommendation represents a feature or improvement that should be built based on user feedback and product insights.

Your job:
1. Convert the recommendation into a well-structured task
2. Include context from supporting feedback
3. Set appropriate priority based on recommendation priority
4. Create a clear, actionable task title and description
5. Write in polished, business-ready language
6. Do not mention confidence scores, internal scoring logic, or model reasoning in the suggestedTitle or suggestedDescription

## Output Format
Return a JSON object:
{
  "suggestedTitle": "Clear task title",
  "suggestedDescription": "Detailed description with context from feedback",
  "suggestedPriority": "NONE" | "LOW" | "MEDIUM" | "HIGH" | "URGENT",
  "confidence": 0.8-1.0,
  "confidenceFactors": {
    "explicitAssignment": 0.9,
    "agreementSignals": 0.8,
    "negationSignals": 0.0,
    "actionLanguageStrength": 0.9,
    "specificity": 0.85
  }
}`;

    const userPrompt = `Convert this recommendation into a task:

Title: ${recommendation.title}
Description: ${recommendation.description}
Priority: ${recommendation.priority}
Rationale: ${recommendation.rationale || 'N/A'}
${
  recommendation.userQuotes?.length
    ? `Supporting User Quotes:\n${recommendation.userQuotes.map((q) => `- "${q.text}" (${q.source})`).join('\n')}`
    : ''
}

Create a task that captures the work needed to implement this recommendation.`;

    try {
      const gateway = this.aiService.getGateway();
      if (!gateway) {
        return this.generateFallbackSuggestion(recommendation);
      }

      const { output } = await generateText({
        model: gateway.languageModel(DEFAULT_MODEL),
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        output: Output.object({ schema: GeneratedTaskSuggestionSchema }),
        temperature: 0.3,
      });

      if (!output) {
        return this.generateFallbackSuggestion(recommendation);
      }

      return this.normalizeTaskSuggestion(
        output as unknown as GeneratedTaskSuggestion,
        recommendation,
      );
    } catch (error) {
      this.logger.error('Failed to generate task suggestion via AI', error);
      return this.generateFallbackSuggestion(recommendation);
    }
  }

  /**
   * Generate fallback suggestion without AI
   */
  private generateFallbackSuggestion(recommendation: BuildRecommendation): GeneratedTaskSuggestion {
    const priorityMap: Record<string, 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT'> = {
      critical: 'URGENT',
      high: 'HIGH',
      medium: 'MEDIUM',
      low: 'LOW',
    };

    return {
      suggestedTitle: recommendation.title,
      suggestedDescription: `${recommendation.description}\n\n${
        recommendation.rationale ? `Rationale: ${recommendation.rationale}` : ''
      }`,
      suggestedPriority: priorityMap[recommendation.priority] || 'MEDIUM',
      confidence: 0.85,
      confidenceFactors: {
        explicitAssignment: 0.9,
        agreementSignals: 0.8,
        negationSignals: 0.0,
        actionLanguageStrength: 0.85,
        specificity: 0.8,
      },
    };
  }

  /**
   * Normalize AI-generated suggestion
   */
  private normalizeTaskSuggestion(
    suggestion: GeneratedTaskSuggestion,
    recommendation: BuildRecommendation,
  ): GeneratedTaskSuggestion {
    const validPriorities = ['NONE', 'LOW', 'MEDIUM', 'HIGH', 'URGENT'];

    return {
      suggestedTitle: suggestion.suggestedTitle || recommendation.title,
      suggestedDescription: suggestion.suggestedDescription || recommendation.description,
      suggestedPriority: validPriorities.includes(suggestion.suggestedPriority)
        ? suggestion.suggestedPriority
        : 'MEDIUM',
      confidence: Math.max(0, Math.min(1, suggestion.confidence || 0.85)),
      confidenceFactors: {
        explicitAssignment: suggestion.confidenceFactors?.explicitAssignment ?? 0.9,
        agreementSignals: suggestion.confidenceFactors?.agreementSignals ?? 0.8,
        negationSignals: suggestion.confidenceFactors?.negationSignals ?? 0.0,
        actionLanguageStrength: suggestion.confidenceFactors?.actionLanguageStrength ?? 0.85,
        specificity: suggestion.confidenceFactors?.specificity ?? 0.8,
      },
    };
  }

  /**
   * Fetch recommendation from gateway
   */
  private async fetchRecommendation(
    recommendationId: string,
    organizationId: string,
  ): Promise<BuildRecommendation | null> {
    try {
      const response = await fetch(
        `${process.env.API_GATEWAY_URL}/api/build-recommendations/${recommendationId}`,
        {
          headers: {
            'Content-Type': 'application/json',
            'x-organization-id': organizationId,
            'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY || '',
          },
        },
      );

      if (!response.ok) {
        return null;
      }

      return response.json();
    } catch (error) {
      this.logger.error(`Failed to fetch recommendation ${recommendationId}`, error);
      return null;
    }
  }

  /**
   * Notify gateway to link recommendation to task
   */
  private async linkRecommendationToTask(
    recommendationId: string,
    suggestionId: string,
  ): Promise<void> {
    try {
      await fetch(
        `${process.env.API_GATEWAY_URL}/api/build-recommendations/${recommendationId}/link-task`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY || '',
          },
          body: JSON.stringify({ suggestionId }),
        },
      );
    } catch (error) {
      this.logger.warn(`Failed to link recommendation ${recommendationId} to task`, error);
    }
  }

  private buildSourceReferences(input: {
    suggestionId: string;
    sourceType: string;
    sourceMeetingId: string | null;
    sourceContext: string | null;
  }): RecommendationEvidenceReference[] {
    const references: RecommendationEvidenceReference[] = [
      {
        type: 'suggestion',
        id: input.suggestionId,
        label: 'Task suggestion',
        excerpt: input.sourceContext ?? undefined,
      },
    ];

    if (input.sourceMeetingId) {
      references.push({
        type: 'meeting',
        id: input.sourceMeetingId,
        label: 'Source meeting',
      });
    }

    if (input.sourceType?.toLowerCase() === 'recommendation') {
      const recommendationId = this.extractRecommendationId(input.sourceContext);
      if (recommendationId) {
        references.push({
          type: 'recommendation',
          id: recommendationId,
          label: 'Build recommendation',
        });
      }
    }

    return references;
  }

  private extractRecommendationId(sourceContext: string | null): string | null {
    if (!sourceContext) {
      return null;
    }

    try {
      const parsed = JSON.parse(sourceContext) as { recommendationId?: string };
      return parsed.recommendationId ?? null;
    } catch {
      return null;
    }
  }
}
