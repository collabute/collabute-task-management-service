import { Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { VercelAiService } from '../ai';
import { DrizzleService } from '../database/drizzle.service';
import {
  taskSuggestions,
  suggestionAuditLog,
  linearWorkspaces,
} from '../database/schema';
import type {
  GenerateSuggestionsInput,
  AISuggestion,
  ConfidenceFactors,
  InferredLabel,
  DuplicateIndicator,
  LinearTeamMember,
  ExistingTaskContext,
} from './suggestion.types';
import { AssigneeResolverService } from './assignee-resolver.service';
import { resolveDate } from './date-resolver';
import { LinearApiService } from '../linear/linear-api.service';
import { ExternalTasksService } from '../external-tasks/external-tasks.service';

const DEFAULT_MODEL = 'anthropic/claude-3-5-sonnet-20241022';
const SUGGESTION_EXPIRY_HOURS = 72;

interface EnhancedAISuggestion extends AISuggestion {
  confidenceFactors?: ConfidenceFactors;
  suggestedAssigneeName?: string;
  rawDueDateExpression?: string;
  duplicateIndicator?: DuplicateIndicator;
  relatedIssueKeys?: string[];
  inferredLabels?: InferredLabel[];
  speakerAttribution?: string;
  timestampContext?: number;
}

interface ProcessedSuggestion extends EnhancedAISuggestion {
  resolvedAssigneeLinearId?: string;
  resolvedRelatedTaskIds?: string[];
}

@Injectable()
export class SuggestionGeneratorService {
  private readonly logger = new Logger(SuggestionGeneratorService.name);

  constructor(
    private readonly aiService: VercelAiService,
    private readonly drizzle: DrizzleService,
    private readonly assigneeResolver: AssigneeResolverService,
    private readonly linearApi: LinearApiService,
    private readonly externalTasks: ExternalTasksService,
  ) {}

  async generateFromMeeting(input: GenerateSuggestionsInput): Promise<string[]> {
    if (!this.aiService.isAvailable()) {
      this.logger.warn('AI service not available, skipping suggestion generation');
      return [];
    }

    this.logger.log(`Generating suggestions for meeting ${input.meetingId}`);

    // Auto-fetch Linear context if not provided
    const enrichedInput = await this.enrichInputWithLinearContext(input);

    const rawSuggestions = await this.callAI(enrichedInput);

    if (rawSuggestions.length === 0) {
      this.logger.log('No suggestions generated from meeting');
      return [];
    }

    // Post-process suggestions with date and assignee resolution
    const suggestions = this.postProcessSuggestions(rawSuggestions, enrichedInput);

    const expiresAt = new Date();
    expiresAt.setHours(expiresAt.getHours() + SUGGESTION_EXPIRY_HOURS);

    const createdIds: string[] = [];

    for (const suggestion of suggestions) {
      const [created] = await this.drizzle.db
        .insert(taskSuggestions)
        .values({
          type: suggestion.type,
          status: 'PENDING',
          sourceType: 'meeting',
          sourceMeetingId: input.meetingId,
          sourceContext: suggestion.sourceContext,
          title: suggestion.title,
          description: suggestion.description,
          suggestedTitle: suggestion.suggestedTitle,
          suggestedDescription: suggestion.suggestedDescription,
          suggestedPriority: suggestion.suggestedPriority,
          suggestedDueDate: suggestion.suggestedDueDate
            ? new Date(suggestion.suggestedDueDate)
            : null,
          targetExternalTaskId: suggestion.targetExternalTaskId,
          proposedChanges: suggestion.proposedChanges,
          confidence: suggestion.confidence,
          providerType: input.providerType,
          connectionId: input.connectionId,
          targetProjectId: input.targetProjectId,
          expiresAt,
          organizationId: input.organizationId,
          createdForUserId: input.userId,

          // Phase 1: Enhanced fields
          confidenceFactors: suggestion.confidenceFactors ?? null,
          suggestedAssigneeLinearId: suggestion.resolvedAssigneeLinearId ?? null,
          suggestedAssigneeName: suggestion.suggestedAssigneeName ?? null,
          rawDueDateExpression: suggestion.rawDueDateExpression ?? null,
          duplicateOf: suggestion.duplicateIndicator?.matchingIssueId ?? null,
          duplicateIndicator: suggestion.duplicateIndicator ?? null,

          // Phase 2: Contextual enrichment
          relatedExternalTaskIds: suggestion.resolvedRelatedTaskIds ?? null,
          relatedExternalTaskKeys: suggestion.relatedIssueKeys ?? null,
          inferredLabels: suggestion.inferredLabels ?? null,
        })
        .returning({ id: taskSuggestions.id });

      createdIds.push(created.id);

      // Log creation with enhanced metadata
      await this.drizzle.db.insert(suggestionAuditLog).values({
        suggestionId: created.id,
        action: 'created',
        actorType: 'ai',
        newStatus: 'PENDING',
        metadata: {
          model: DEFAULT_MODEL,
          confidence: suggestion.confidence,
          confidenceFactors: suggestion.confidenceFactors,
          hasDuplicateIndicator: !!suggestion.duplicateIndicator,
          hasAssignee: !!suggestion.resolvedAssigneeLinearId,
        },
      });
    }

    this.logger.log(
      `Generated ${createdIds.length} suggestions for meeting ${input.meetingId}`,
    );

    return createdIds;
  }

  /**
   * Post-process AI suggestions with date and assignee resolution
   */
  private postProcessSuggestions(
    suggestions: EnhancedAISuggestion[],
    input: GenerateSuggestionsInput,
  ): ProcessedSuggestion[] {
    const referenceDate = input.meetingStartTime ?? new Date();

    return suggestions.map((suggestion) => {
      const processed: ProcessedSuggestion = { ...suggestion };

      // Resolve assignee if name provided
      if (suggestion.suggestedAssigneeName && input.linearTeamMembers) {
        const resolved = this.assigneeResolver.resolveAssignee(
          suggestion.suggestedAssigneeName,
          {
            participants: input.participants,
            linearTeamMembers: input.linearTeamMembers,
          },
        );

        if (resolved) {
          processed.resolvedAssigneeLinearId = resolved.linearUserId;
          this.logger.debug(
            `Resolved assignee "${suggestion.suggestedAssigneeName}" to ${resolved.displayName} (${resolved.matchReason})`,
          );
        }
      }

      // Resolve date expression if provided
      if (suggestion.rawDueDateExpression && !suggestion.suggestedDueDate) {
        const resolved = resolveDate(suggestion.rawDueDateExpression, {
          referenceDate,
          sprintEndDate: input.sprintEndDate,
        });

        if (resolved) {
          processed.suggestedDueDate = resolved.date.toISOString();
          this.logger.debug(
            `Resolved date "${suggestion.rawDueDateExpression}" to ${resolved.date.toISOString()}`,
          );
        }
      }

      // Map related issue keys to IDs if we have existing tasks
      if (suggestion.relatedIssueKeys && input.existingTasks) {
        processed.resolvedRelatedTaskIds = suggestion.relatedIssueKeys
          .map((key) => {
            const task = input.existingTasks?.find((t) => t.externalKey === key);
            return task?.id;
          })
          .filter((id): id is string => !!id);
      }

      return processed;
    });
  }

  /**
   * Enrich the input with Linear team members and existing tasks if not provided
   */
  private async enrichInputWithLinearContext(
    input: GenerateSuggestionsInput,
  ): Promise<GenerateSuggestionsInput> {
    // Skip if already provided
    if (input.linearTeamMembers?.length && input.existingTasks?.length) {
      return input;
    }

    try {
      // Get the Linear workspace for this organization
      const [workspace] = await this.drizzle.db
        .select({
          defaultTeamId: linearWorkspaces.defaultTeamId,
        })
        .from(linearWorkspaces)
        .where(eq(linearWorkspaces.organizationId, input.organizationId))
        .limit(1);

      if (!workspace?.defaultTeamId) {
        this.logger.debug(
          `No Linear workspace or default team for org ${input.organizationId}`,
        );
        return input;
      }

      const enriched = { ...input };

      // Fetch Linear team members if not provided
      if (!input.linearTeamMembers?.length) {
        try {
          const members = await this.linearApi.listTeamMembers(
            input.organizationId,
            workspace.defaultTeamId,
          );

          enriched.linearTeamMembers = members
            .filter((m) => m.active !== false)
            .map((m) => ({
              linearUserId: m.id,
              displayName: m.displayName || m.name,
              email: m.email,
            }));

          this.logger.debug(
            `Fetched ${enriched.linearTeamMembers.length} Linear team members`,
          );
        } catch (error) {
          this.logger.warn(
            `Failed to fetch Linear team members: ${error instanceof Error ? error.message : 'Unknown'}`,
          );
        }
      }

      // Fetch existing tasks if not provided
      if (!input.existingTasks?.length) {
        try {
          const result = await this.externalTasks.listTasks(
            input.organizationId,
            { limit: 100 },
          );

          enriched.existingTasks = result.tasks.map(
            (t): ExistingTaskContext => ({
              id: t.id,
              externalId: t.externalId,
              externalKey: t.externalKey,
              title: t.title,
              description: t.description ?? undefined,
              status: t.status,
              priority: t.priority,
            }),
          );

          this.logger.debug(
            `Fetched ${enriched.existingTasks.length} existing tasks for deduplication`,
          );
        } catch (error) {
          this.logger.warn(
            `Failed to fetch existing tasks: ${error instanceof Error ? error.message : 'Unknown'}`,
          );
        }
      }

      return enriched;
    } catch (error) {
      this.logger.warn(
        `Failed to enrich input with Linear context: ${error instanceof Error ? error.message : 'Unknown'}`,
      );
      return input;
    }
  }

  private async callAI(
    input: GenerateSuggestionsInput,
  ): Promise<EnhancedAISuggestion[]> {
    const systemPrompt = this.buildSystemPrompt();
    const userPrompt = this.buildUserPrompt(input);

    const response = await this.aiService.generateJson<EnhancedAISuggestion[]>(
      {
        model: DEFAULT_MODEL,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.3,
      },
      (text) => {
        const parsed = JSON.parse(text);
        return Array.isArray(parsed) ? parsed : parsed.suggestions || [];
      },
    );

    // Filter by calculated confidence (from factors or raw)
    return response.filter((s) => {
      const effectiveConfidence = s.confidenceFactors
        ? this.calculateConfidenceFromFactors(s.confidenceFactors)
        : s.confidence;
      return effectiveConfidence >= 0.5;
    });
  }

  /**
   * Calculate overall confidence from individual factors
   */
  private calculateConfidenceFromFactors(factors: ConfidenceFactors): number {
    const weights = {
      explicitAssignment: 0.3,
      agreementSignals: 0.15,
      negationSignals: -0.2, // Negative weight for negation
      actionLanguageStrength: 0.2,
      specificity: 0.35,
    };

    let weighted =
      factors.explicitAssignment * weights.explicitAssignment +
      factors.agreementSignals * weights.agreementSignals +
      factors.negationSignals * weights.negationSignals +
      factors.actionLanguageStrength * weights.actionLanguageStrength +
      factors.specificity * weights.specificity;

    // Normalize to 0-1 range
    weighted = Math.max(0, Math.min(1, weighted + 0.2)); // Offset for base confidence

    return weighted;
  }

  private buildSystemPrompt(): string {
    return `You are a task management assistant that analyzes meeting transcripts and suggests tasks.

Your job is to:
1. Identify action items mentioned in meetings
2. Suggest creating new tasks for clear action items
3. Suggest updating existing tasks when they're discussed
4. Assign appropriate priority based on urgency mentioned
5. Extract due dates and assignees when mentioned
6. Detect potential duplicates with existing tasks

## Output Format
Return a JSON array of suggestions. Each suggestion should have:

### Required Fields
- type: "CREATE_TASK" | "UPDATE_TASK" | "CHANGE_STATUS" | "CHANGE_PRIORITY" | "UPDATE_DUE_DATE"
- title: Short human-readable summary of the suggestion
- description: Why you're suggesting this (include speaker attribution and timestamp if available)
- confidence: 0.0 to 1.0 (overall confidence score)
- sourceContext: The exact quote from the transcript that triggered this

### Confidence Scoring (REQUIRED for all suggestions)
Provide a confidenceFactors object with scores from 0.0 to 1.0 for each:
- explicitAssignment: Direct assignment like "John, can you..." or "@Sarah will..." = high (0.8-1.0)
- agreementSignals: Agreement language like "sounds good", "let's do it", "agreed" = boost
- negationSignals: Rejection language like "actually, let's not", "maybe later" = high means LOW confidence
- actionLanguageStrength: Strength of action verbs - "we need to" (0.8) vs "we could" (0.4) vs "we might" (0.2)
- specificity: Clear deliverable (0.8+) vs vague idea (0.3)

### For CREATE_TASK suggestions
- suggestedTitle: Title for the new task
- suggestedDescription: Description with context (speaker, timestamp if available)
- suggestedPriority: (optional) "NONE" | "LOW" | "MEDIUM" | "HIGH" | "URGENT"
- suggestedAssigneeName: (optional) Name extracted from transcript like "John" or "Sarah"
- rawDueDateExpression: (optional) Exact expression like "by Friday", "next week", "end of sprint"

### For UPDATE operations
- targetExternalTaskId: ID of the task to update from the existing tasks list
- proposedChanges: Array of {field, oldValue, newValue}

### Duplicate Detection
If a suggestion might duplicate an existing task:
- duplicateIndicator: {
    likelyDuplicate: boolean,
    matchingIssueKey: "ENG-123",
    matchingIssueId: "id from existing tasks",
    similarityScore: 0.0-1.0,
    recommendation: "create" | "update" | "skip"
  }

### Related Issues & Labels
- relatedIssueKeys: Array of issue keys mentioned (e.g., ["ENG-123", "BUG-456"])
- inferredLabels: Array of {type: "task_type" | "component" | "area", value: string, confidence: number}
  - task_type: "bug", "feature", "refactor", "tech-debt", "documentation"
  - component: detected from context like "API", "frontend", "database"
  - area: detected from context like "auth", "billing", "onboarding"

### Speaker Attribution (when transcript segments provided)
- speakerAttribution: Name of the person who mentioned this task
- timestampContext: Seconds into the meeting when this was discussed

## Guidelines
- Only suggest tasks for clear, actionable items
- Set confidence lower (0.5-0.7) for implicit action items
- Set confidence higher (0.8-1.0) for explicit assignments
- Always provide confidenceFactors breakdown
- Don't create duplicates - use duplicateIndicator to flag potential matches
- Prefer updating existing tasks over creating new ones when appropriate
- Extract assignee names exactly as spoken (we'll resolve to IDs later)
- Extract date expressions exactly as spoken (we'll resolve to dates later)

Return an empty array [] if no actionable items found.`;
  }

  private buildUserPrompt(input: GenerateSuggestionsInput): string {
    let prompt = `## Meeting Transcript Summary\n${input.transcriptSummary}\n\n`;

    // Add transcript segments if available (for speaker attribution)
    if (input.transcriptSegments && input.transcriptSegments.length > 0) {
      prompt += `## Transcript Segments (with timing)\n`;
      input.transcriptSegments.slice(0, 50).forEach((segment) => {
        const speaker = segment.speakerName || segment.speakerLabel || 'Unknown';
        const timeStr = this.formatTime(segment.startTime);
        prompt += `[${timeStr}] ${speaker}: ${segment.text}\n`;
      });
      prompt += '\n';
    }

    if (input.actionItems && input.actionItems.length > 0) {
      prompt += `## Pre-extracted Action Items\n`;
      input.actionItems.forEach((item, i) => {
        prompt += `${i + 1}. ${item}\n`;
      });
      prompt += '\n';
    }

    // Add meeting participants for assignee matching
    if (input.participants && input.participants.length > 0) {
      prompt += `## Meeting Participants\n`;
      input.participants.forEach((p) => {
        prompt += `- ${p.displayName}${p.email ? ` (${p.email})` : ''}\n`;
      });
      prompt += '\n';
    }

    // Add Linear team members for assignee suggestions
    if (input.linearTeamMembers && input.linearTeamMembers.length > 0) {
      prompt += `## Team Members (for assignee matching)\n`;
      input.linearTeamMembers.forEach((m) => {
        prompt += `- ${m.displayName}${m.email ? ` (${m.email})` : ''}\n`;
      });
      prompt += '\n';
    }

    if (input.existingTasks && input.existingTasks.length > 0) {
      prompt += `## Existing Tasks (check for updates/duplicates)\n`;
      input.existingTasks.forEach((task) => {
        prompt += `- [${task.externalKey}] (id: ${task.id}) ${task.title} (${task.status})\n`;
        if (task.description) {
          prompt += `  Description: ${task.description.slice(0, 100)}...\n`;
        }
      });
      prompt += '\n';
    }

    // Add sprint context if available
    if (input.sprintEndDate) {
      prompt += `## Sprint Context\n`;
      prompt += `Current sprint ends: ${input.sprintEndDate.toISOString().split('T')[0]}\n`;
      prompt += '\n';
    }

    if (input.meetingStartTime) {
      prompt += `## Meeting Context\n`;
      prompt += `Meeting date: ${input.meetingStartTime.toISOString().split('T')[0]}\n`;
      prompt += '\n';
    }

    prompt += `Please analyze and return task suggestions as JSON.`;

    return prompt;
  }

  private formatTime(seconds: number): string {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  }
}
