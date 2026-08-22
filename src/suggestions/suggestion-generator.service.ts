import { Injectable, Logger } from '@nestjs/common';
import { eq, and } from 'drizzle-orm';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { VercelAiService, PosthogAnalyticsService, type LlmAnalyticsContext } from '../ai';
import { mergeBedrockGatewayProviderOptions } from '../ai/ai-gateway-provider';
import {
  TASK_ANALYTICS_EVENTS,
  trackTaskEvent,
} from '../analytics/collabute-analytics';
import { DrizzleService } from '../database/drizzle.service';
import {
  taskSuggestions,
  suggestionAuditLog,
  linearWorkspaces,
  taskProviderConnections,
} from '../database/schema';
import type {
  GenerateSuggestionsInput,
  AISuggestion,
  ConfidenceFactors,
  InferredLabel,
  DuplicateIndicator,
  ExistingTaskContext,
} from './suggestion.types';
import { AssigneeResolverService } from './assignee-resolver.service';
import { resolveDate } from './date-resolver';
import { LinearApiService } from '../linear/linear-api.service';
import { ExternalTasksService } from '../external-tasks/external-tasks.service';
import { TaskDestinationService } from '../task-destination';
import { ContextPublisherService } from '../context-graph/context-publisher.service';
import { GatewayMemoryClient } from '../common';
import { resolveTranscriptCitation } from './resolve-transcript-citation';
import { DEFAULT_MODEL } from '../common/constants';

// Zod schema for structured output
const EnhancedAISuggestionSchema = z.object({
  type: z.enum(['CREATE_TASK', 'UPDATE_TASK', 'LINK_TASKS']),
  title: z.string(),
  description: z.string(),
  sourceContext: z.string(),
  suggestedTitle: z.string().nullable(),
  suggestedDescription: z.string().nullable(),
  suggestedPriority: z.enum(['NONE', 'LOW', 'MEDIUM', 'HIGH', 'URGENT']).nullable(),
  suggestedDueDate: z.string().nullable(),
  targetExternalTaskId: z.string().nullable(),
  proposedChanges: z
    .array(
      z.object({
        field: z.string(),
        oldValue: z.string().nullable(),
        newValue: z.string().nullable(),
      }),
    )
    .nullable(),
  confidence: z.number().min(0).max(1),
  reasoning: z.string().nullable(),
  confidenceFactors: z
    .object({
      explicitAssignment: z.number().min(0).max(1),
      agreementSignals: z.number().min(0).max(1),
      negationSignals: z.number().min(0).max(1),
      actionLanguageStrength: z.number().min(0).max(1),
      specificity: z.number().min(0).max(1),
    })
    .nullable(),
  suggestedAssigneeName: z.string().nullable(),
  rawDueDateExpression: z.string().nullable(),
  duplicateIndicator: z
    .object({
      likelyDuplicate: z.boolean(),
      matchingIssueKey: z.string().nullable(),
      matchingIssueId: z.string().nullable(),
      similarityScore: z.number().min(0).max(1),
      recommendation: z.enum(['create', 'update', 'skip']),
    })
    .nullable(),
  relatedIssueKeys: z.array(z.string()).nullable(),
  inferredLabels: z
    .array(
      z.object({
        type: z.enum(['task_type', 'component', 'area', 'custom']),
        value: z.string(),
        confidence: z.number().min(0).max(1),
      }),
    )
    .nullable(),
  speakerAttribution: z.string().nullable(),
  timestampContext: z.number().nullable(),
});

type StructuredAISuggestion = z.infer<typeof EnhancedAISuggestionSchema>;
const SUGGESTION_EXPIRY_HOURS = 72;

interface SuggestionGraphContext {
  recentDecisions: Array<{
    id: string;
    title: string;
    description: string;
    decisionType: string;
    madeAt: string;
  }>;
  pastSuggestionOutcomes: Array<{
    type: string;
    title: string;
    outcome: 'approved' | 'rejected' | 'modified';
    modifications?: string[];
  }>;
  userPreferences: {
    priorityBias?: 'increase' | 'decrease';
    prefersVerbStartTitles?: boolean;
    averageModificationRate?: number;
  };
}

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
  sourceSegmentId?: string | null;
  sourceStartTime?: number | null;
  sourceEndTime?: number | null;
}

@Injectable()
export class SuggestionGeneratorService {
  private readonly logger = new Logger(SuggestionGeneratorService.name);

  constructor(
    private readonly aiService: VercelAiService,
    private readonly analytics: PosthogAnalyticsService,
    private readonly drizzle: DrizzleService,
    private readonly assigneeResolver: AssigneeResolverService,
    private readonly linearApi: LinearApiService,
    private readonly externalTasks: ExternalTasksService,
    private readonly taskDestination: TaskDestinationService,
    private readonly contextPublisher: ContextPublisherService,
    private readonly gatewayMemory: GatewayMemoryClient,
  ) {}

  async generateFromMeeting(input: GenerateSuggestionsInput): Promise<string[]> {
    if (!this.aiService.isAvailable()) {
      this.logger.warn('AI service not available, skipping suggestion generation');
      return [];
    }

    const startTime = Date.now();
    const workflowTraceId = `task_suggestion_workflow_${input.meetingId}`;
    this.logger.log(`Generating suggestions for meeting ${input.meetingId}`);
    trackTaskEvent(this.analytics, {
      event: TASK_ANALYTICS_EVENTS.WORKFLOW_STARTED,
      distinctId: input.userId,
      organizationId: input.organizationId,
      traceId: workflowTraceId,
      properties: {
        workflowType: 'task_suggestion_generation',
        meetingId: input.meetingId,
      },
    });

    // Create PostHog trace
    const trace = this.analytics.createTrace({
      name: 'suggestion-generation',
      userId: input.userId,
      input: {
        meetingId: input.meetingId,
        transcriptLength: input.transcriptSummary?.length,
        existingTasksCount: input.existingTasks?.length,
      },
      metadata: {
        organizationId: input.organizationId,
        providerType: input.providerType,
      },
    });

    try {
      // Auto-fetch Linear context if not provided
      const enrichSpan = trace?.span({ name: 'enrich-context' });
      const enrichedInput = await this.enrichInputWithLinearContext(input);
      enrichSpan?.end({
        output: {
          teamMembersCount: enrichedInput.linearTeamMembers?.length,
          existingTasksCount: enrichedInput.existingTasks?.length,
        },
      });

      // Fetch organizational context from the memory graph + memory injection in parallel
      const graphSpan = trace?.span({ name: 'fetch-graph-context' });
      const [graphContext, memoryContext] = await Promise.all([
        this.fetchSuggestionContext(enrichedInput),
        this.gatewayMemory.getMemory({
          userId: input.userId,
          organizationId: input.organizationId,
          intentType: 'suggestion_generation',
          meetingId: input.meetingId,
        }),
      ]);
      graphSpan?.end({
        output: {
          decisionsCount: graphContext?.recentDecisions.length ?? 0,
          outcomesCount: graphContext?.pastSuggestionOutcomes.length ?? 0,
          memoryConfidence: memoryContext.confidence,
        },
      });

      // Call AI
      const aiSpan = trace?.span({
        name: 'ai-generation',
        input: { model: DEFAULT_MODEL },
      });
      const rawSuggestions = await this.callAI(
        enrichedInput,
        graphContext,
        memoryContext.systemPromptAddendum,
      );
      aiSpan?.end({ output: { suggestionCount: rawSuggestions.length } });

      if (rawSuggestions.length === 0) {
        this.logger.log('No suggestions generated from meeting');
        trace?.update({ output: { suggestionsGenerated: 0 } });
        this.analytics.flush().catch(() => {});
        return [];
      }

      // Post-process suggestions with date and assignee resolution
      const processSpan = trace?.span({ name: 'post-process' });
      const suggestions = this.postProcessSuggestions(rawSuggestions, enrichedInput);
      processSpan?.end({ output: { processed: suggestions.length } });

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
            sourceSegmentId: suggestion.sourceSegmentId ?? null,
            sourceStartTime: suggestion.sourceStartTime ?? null,
            sourceEndTime: suggestion.sourceEndTime ?? null,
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

      this.logger.log(`Generated ${createdIds.length} suggestions for meeting ${input.meetingId}`);

      // Publish trace to context graph
      void this.contextPublisher.publishSuggestionGenerated({
        traceId: trace?.id ?? `suggestion_${input.meetingId}_${Date.now()}`,
        organizationId: input.organizationId,
        userId: input.userId,
        meetingId: input.meetingId,
        model: DEFAULT_MODEL,
        suggestionsCount: createdIds.length,
        duration: Date.now() - startTime,
        contextUsed: {
          decisionsCount: graphContext?.recentDecisions.length ?? 0,
          pastOutcomesCount: graphContext?.pastSuggestionOutcomes.length ?? 0,
          existingTasksCount: enrichedInput.existingTasks?.length ?? 0,
        },
      });

      trace?.update({ output: { suggestionsGenerated: createdIds.length } });
      this.analytics.flush().catch(() => {});
      trackTaskEvent(this.analytics, {
        event: TASK_ANALYTICS_EVENTS.WORKFLOW_COMPLETED,
        distinctId: input.userId,
        organizationId: input.organizationId,
        traceId: workflowTraceId,
        properties: {
          workflowType: 'task_suggestion_generation',
          meetingId: input.meetingId,
          suggestionsGenerated: createdIds.length,
          durationMs: Date.now() - startTime,
        },
      });

      return createdIds;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      trace?.update({ output: { error: message } });
      this.analytics.flush().catch(() => {});
      trackTaskEvent(this.analytics, {
        event: TASK_ANALYTICS_EVENTS.WORKFLOW_FAILED,
        distinctId: input.userId,
        organizationId: input.organizationId,
        traceId: workflowTraceId,
        properties: {
          workflowType: 'task_suggestion_generation',
          meetingId: input.meetingId,
          durationMs: Date.now() - startTime,
          error: message,
        },
      });
      throw error;
    }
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
        const resolved = this.assigneeResolver.resolveAssignee(suggestion.suggestedAssigneeName, {
          participants: input.participants,
          linearTeamMembers: input.linearTeamMembers,
        });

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

      const citation = resolveTranscriptCitation({
        quote: suggestion.sourceContext,
        timestampSeconds: suggestion.timestampContext,
        segments: input.transcriptSegments ?? [],
      });
      if (citation) {
        processed.sourceSegmentId = citation.sourceSegmentId;
        processed.sourceStartTime = citation.sourceStartTime;
        processed.sourceEndTime = citation.sourceEndTime;
      }

      return processed;
    });
  }

  /**
   * Enrich the input with Linear team members and existing tasks if not provided.
   * Also resolves providerType and connectionId when missing (e.g. from meeting-service).
   */
  private async enrichInputWithLinearContext(
    input: GenerateSuggestionsInput,
  ): Promise<GenerateSuggestionsInput> {
    const enriched = { ...input };

    const executionProvider = await this.taskDestination.resolveExecutionProvider(
      input.organizationId,
      enriched.providerType,
    );

    if (executionProvider === 'COLLABUTE') {
      const connection = await this.externalTasks.ensureCollabuteConnection(input.organizationId);
      enriched.providerType = 'COLLABUTE';
      enriched.connectionId = connection.id;
      enriched.targetProjectId = undefined;
    } else if (!enriched.providerType || !enriched.connectionId) {
      const [connection] = await this.drizzle.db
        .select({
          id: taskProviderConnections.id,
          providerType: taskProviderConnections.providerType,
          defaultProjectId: taskProviderConnections.defaultProjectId,
        })
        .from(taskProviderConnections)
        .where(
          and(
            eq(taskProviderConnections.organizationId, input.organizationId),
            eq(taskProviderConnections.providerType, executionProvider),
          ),
        )
        .limit(1);

      if (connection) {
        enriched.providerType = connection.providerType;
        enriched.connectionId = connection.id;
        enriched.targetProjectId =
          enriched.targetProjectId ?? connection.defaultProjectId ?? undefined;
      }
    }

    if (executionProvider === 'COLLABUTE') {
      if (!enriched.existingTasks?.length) {
        try {
          const result = await this.externalTasks.listTasks(input.organizationId, {
            providerType: 'COLLABUTE',
            limit: 100,
          });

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
        } catch (error) {
          this.logger.warn(
            `Failed to fetch Collabute tasks: ${error instanceof Error ? error.message : 'Unknown'}`,
          );
        }
      }

      return enriched;
    }

    // Skip team/task fetch if already provided
    if (enriched.linearTeamMembers?.length && enriched.existingTasks?.length) {
      return enriched;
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
        this.logger.debug(`No Linear workspace or default team for org ${input.organizationId}`);
        return enriched;
      }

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

          this.logger.debug(`Fetched ${enriched.linearTeamMembers.length} Linear team members`);
        } catch (error) {
          this.logger.warn(
            `Failed to fetch Linear team members: ${error instanceof Error ? error.message : 'Unknown'}`,
          );
        }
      }

      // Fetch existing tasks if not provided
      if (!input.existingTasks?.length) {
        try {
          const result = await this.externalTasks.listTasks(input.organizationId, { limit: 100 });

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
      return enriched;
    }
  }

  private async callAI(
    input: GenerateSuggestionsInput,
    graphContext: SuggestionGraphContext | null,
    memoryAddendum?: string,
  ): Promise<EnhancedAISuggestion[]> {
    if (!this.aiService.getGateway()) {
      throw new Error('AI Gateway not available');
    }

    const systemPrompt = this.buildSystemPrompt();
    const userPrompt = this.buildUserPrompt(input, graphContext, memoryAddendum);
    const analytics: LlmAnalyticsContext = {
      distinctId: input.userId,
      traceId: `task_suggestions_${input.meetingId}`,
      groups: { organization: input.organizationId },
      privacyMode: true,
      properties: {
        aiSurface: 'task-suggestion-generation',
        meetingId: input.meetingId,
      },
    };

    const { output } = await generateText({
      model: this.aiService.getLanguageModel(DEFAULT_MODEL, analytics),
      instructions: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
      output: Output.array({ element: EnhancedAISuggestionSchema }),
      temperature: 0.3,
      providerOptions: mergeBedrockGatewayProviderOptions(),
    });

    if (!output) {
      return [];
    }

    const response = (output as unknown as StructuredAISuggestion[]).map((suggestion) =>
      this.normalizeStructuredSuggestion(suggestion),
    );

    // Filter by calculated confidence (from factors or raw)
    return response.filter((s: EnhancedAISuggestion) => {
      const effectiveConfidence = s.confidenceFactors
        ? this.calculateConfidenceFromFactors(s.confidenceFactors)
        : s.confidence;
      return effectiveConfidence >= 0.5;
    });
  }

  private normalizeStructuredSuggestion(suggestion: StructuredAISuggestion): EnhancedAISuggestion {
    const duplicateIndicator = suggestion.duplicateIndicator
      ? {
          likelyDuplicate: suggestion.duplicateIndicator.likelyDuplicate,
          matchingIssueKey: suggestion.duplicateIndicator.matchingIssueKey ?? undefined,
          matchingIssueId: suggestion.duplicateIndicator.matchingIssueId ?? undefined,
          similarityScore: suggestion.duplicateIndicator.similarityScore,
          recommendation: suggestion.duplicateIndicator.recommendation,
        }
      : undefined;

    return {
      type: suggestion.type,
      title: suggestion.title,
      description: suggestion.description,
      confidence: suggestion.confidence,
      sourceContext: suggestion.sourceContext,
      suggestedTitle: suggestion.suggestedTitle ?? undefined,
      suggestedDescription: suggestion.suggestedDescription ?? undefined,
      suggestedPriority: suggestion.suggestedPriority ?? undefined,
      suggestedDueDate: suggestion.suggestedDueDate ?? undefined,
      targetExternalTaskId: suggestion.targetExternalTaskId ?? undefined,
      proposedChanges:
        suggestion.proposedChanges?.map((change) => ({
          field: change.field,
          oldValue: change.oldValue,
          newValue: change.newValue,
        })) ?? undefined,
      confidenceFactors: suggestion.confidenceFactors ?? undefined,
      suggestedAssigneeName: suggestion.suggestedAssigneeName ?? undefined,
      rawDueDateExpression: suggestion.rawDueDateExpression ?? undefined,
      duplicateIndicator,
      relatedIssueKeys: suggestion.relatedIssueKeys ?? undefined,
      inferredLabels: suggestion.inferredLabels ?? undefined,
      speakerAttribution: suggestion.speakerAttribution ?? undefined,
      timestampContext: suggestion.timestampContext ?? undefined,
    };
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
    return `You are Collabute's enterprise task suggestion copilot that analyzes meeting transcripts and suggests tasks.

Your job is to:
1. Identify action items mentioned in meetings
2. Suggest creating new tasks for clear action items
3. Suggest updating existing tasks when they're discussed
4. Assign appropriate priority based on urgency mentioned
5. Extract due dates and assignees when mentioned
6. Detect potential duplicates with existing tasks
7. Link tasks to product feedback and insights when relevant

## Product Context Awareness
When extracting tasks, consider:
- If a task relates to user feedback or pain points mentioned in meetings
- If a task addresses a feature request from product insights
- If a task connects to build recommendations
- Link tasks to supporting feedback IDs when available

## Output Format
Return a JSON array of suggestions. Each suggestion should have:
Every object must include every field in the schema. For fields that do not apply, return null instead of omitting the field.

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
- relatedFeedbackIds: (optional) Array of feedback item IDs if this task addresses user feedback
- relatedInsightIds: (optional) Array of product insight IDs if this task addresses a pain point or feature request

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
- Link to product feedback when the task addresses user needs mentioned in feedback
- Write title, suggestedTitle, description, and suggestedDescription in clean, professional, enterprise-ready language
- Do not mention confidence scores, internal scoring logic, or model reasoning inside any user-facing text fields

Return an empty array [] if no actionable items found.`;
  }

  private buildUserPrompt(
    input: GenerateSuggestionsInput,
    graphContext: SuggestionGraphContext | null,
    memoryAddendum?: string,
  ): string {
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

    // Add memory-enriched organizational context
    if (memoryAddendum) {
      prompt += `## Organizational Memory Context\n${memoryAddendum}\n\n`;
    }

    // Add organizational context from the memory graph
    if (graphContext) {
      // Recent team decisions for context and alignment
      if (graphContext.recentDecisions.length > 0) {
        prompt += `## Recent Team Decisions\n`;
        prompt += `These are recent decisions made by the team. Align task suggestions with these when relevant:\n`;
        graphContext.recentDecisions.forEach((d) => {
          prompt += `- [${d.decisionType}] ${d.title}: ${d.description}\n`;
        });
        prompt += '\n';
      }

      // User preferences from past suggestion outcomes
      if (graphContext.userPreferences.averageModificationRate !== undefined) {
        prompt += `## User Preference Patterns\n`;
        if (graphContext.userPreferences.priorityBias) {
          prompt += `- User tends to ${graphContext.userPreferences.priorityBias} suggested priority levels\n`;
        }
        if (graphContext.userPreferences.prefersVerbStartTitles) {
          prompt += `- User prefers task titles that start with action verbs\n`;
        }
        if (graphContext.userPreferences.averageModificationRate > 0.3) {
          prompt += `- User frequently modifies suggestions (${Math.round(graphContext.userPreferences.averageModificationRate * 100)}% rate) - be more conservative\n`;
        }
        prompt += '\n';
      }

      // Past outcomes to avoid repeated mistakes
      const rejectedOutcomes = graphContext.pastSuggestionOutcomes.filter(
        (o) => o.outcome === 'rejected',
      );
      if (rejectedOutcomes.length > 0) {
        prompt += `## Previously Rejected Suggestions (avoid similar patterns)\n`;
        rejectedOutcomes.slice(0, 5).forEach((o) => {
          prompt += `- ${o.type}: "${o.title}"\n`;
        });
        prompt += '\n';
      }
    }

    prompt += `Please analyze and return task suggestions as JSON.`;

    return prompt;
  }

  private formatTime(seconds: number): string {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  }

  /**
   * Fetch organizational context from Gateway's memory graph
   * Returns recent decisions and past suggestion outcomes for smarter suggestions
   */
  private async fetchSuggestionContext(
    input: GenerateSuggestionsInput,
  ): Promise<SuggestionGraphContext | null> {
    const gatewayUrl = process.env.API_GATEWAY_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;

    if (!gatewayUrl || !serviceKey) {
      this.logger.debug('Gateway URL or service key not configured, skipping context fetch');
      return null;
    }

    try {
      const response = await fetch(`${gatewayUrl}/internal/context/suggestions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-key': serviceKey,
        },
        body: JSON.stringify({
          userId: input.userId,
          organizationId: input.organizationId,
          meetingId: input.meetingId,
        }),
      });

      if (!response.ok) {
        this.logger.warn(`Failed to fetch suggestion context: ${response.status}`);
        return null;
      }

      const context = (await response.json()) as SuggestionGraphContext;
      this.logger.debug(
        `Fetched graph context: ${context.recentDecisions.length} decisions, ` +
          `${context.pastSuggestionOutcomes.length} past outcomes`,
      );

      return context;
    } catch (error) {
      this.logger.warn(
        `Failed to fetch suggestion context: ${error instanceof Error ? error.message : 'Unknown'}`,
      );
      return null;
    }
  }
}
