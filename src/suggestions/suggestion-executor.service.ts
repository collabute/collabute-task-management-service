import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DrizzleService } from '../database/drizzle.service';
import {
  taskSuggestions,
  suggestionAuditLog,
  suggestionFeedback,
  type SuggestionStatus,
  type TaskProviderConnection,
} from '../database/schema';
import {
  ExternalTasksService,
  type TaskSourceLink,
} from '../external-tasks/external-tasks.service';
import type { NormalizedTask } from '../providers/types';
import { ContextPublisherService } from '../context-graph/context-publisher.service';
import { GatewayMemoryClient, InboxClient, type TrustOutcome } from '../common';
import { LinearUserMatcherService } from '../linear/linear-user-matcher.service';
import { NotificationGeneratorService } from './notification-generator.service';
import { TaskDestinationService } from '../task-destination';
import type {
  ApproveSuggestionInput,
  RejectSuggestionInput,
  SuggestionExecutionResult,
} from './suggestion.types';

@Injectable()
export class SuggestionExecutorService {
  private readonly logger = new Logger(SuggestionExecutorService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly externalTasks: ExternalTasksService,
    private readonly contextPublisher: ContextPublisherService,
    private readonly inboxClient: InboxClient,
    private readonly linearUserMatcher: LinearUserMatcherService,
    private readonly notificationGenerator: NotificationGeneratorService,
    private readonly gatewayMemory: GatewayMemoryClient,
    private readonly taskDestination: TaskDestinationService,
  ) {}

  async approve(input: ApproveSuggestionInput): Promise<SuggestionExecutionResult> {
    const suggestion = await this.getSuggestion(input.suggestionId, input.organizationId);

    if (!suggestion) {
      throw new NotFoundException(`Suggestion ${input.suggestionId} not found`);
    }

    if (suggestion.status !== 'PENDING') {
      throw new Error(`Suggestion is not pending (status: ${suggestion.status})`);
    }

    // Record feedback for preference learning (before execution)
    await this.recordFeedback(suggestion, input, 'approved');

    // Update status to APPROVED
    await this.updateStatus(input.suggestionId, 'PENDING', 'APPROVED', input.userId, 'approved', {
      modifications: input.modifications,
    });

    // Execute the suggestion
    const result = await this.execute(suggestion, input);

    // Create inbox notification (TASK_APPROVED) after successful execution
    if (
      result.success &&
      result.internalTaskId &&
      result.externalTaskId &&
      result.externalTaskKey &&
      this.inboxClient.isAvailable()
    ) {
      const title = input.modifications?.title || suggestion.suggestedTitle || suggestion.title;
      void this.createTaskApprovedInboxNotification(
        input.userId,
        suggestion.organizationId,
        result.internalTaskId,
        result.externalTaskId,
        result.externalTaskKey,
        title,
        suggestion.providerType ?? 'LINEAR',
      );
    }

    // Update final status
    const finalStatus: SuggestionStatus = result.success ? 'EXECUTED' : 'FAILED';
    await this.updateStatus(
      input.suggestionId,
      'APPROVED',
      finalStatus,
      input.userId,
      'executed',
      { result },
      { executedAt: new Date(), executionResult: result },
    );

    if (result.success) {
      await this.recordTrustOutcome(
        suggestion,
        input.userId,
        this.getApprovalTrustOutcome(suggestion, input.modifications),
        {
          modificationCount: this.countApprovalModificationFields(suggestion, input.modifications),
          executedExternalTask: Boolean(result.externalTaskId),
        },
      );
    }

    // Publish context event for graph storage
    const modifications = input.modifications;
    const finalAssigneeUserId = await this.resolveFinalAssigneeUserId(suggestion, modifications);
    void this.contextPublisher.publishSuggestionReviewed({
      suggestionId: suggestion.id,
      organizationId: suggestion.organizationId,
      userId: input.userId,
      action: 'approved',
      suggestionType: suggestion.type,
      originalConfidence: suggestion.confidence,
      modifications: modifications
        ? {
            titleModified:
              !!modifications.title && modifications.title !== suggestion.suggestedTitle,
            descriptionModified:
              !!modifications.description &&
              modifications.description !== suggestion.suggestedDescription,
            priorityModified:
              !!modifications.priority && modifications.priority !== suggestion.suggestedPriority,
            dueDateModified:
              !!modifications.dueDate &&
              modifications.dueDate?.getTime() !== suggestion.suggestedDueDate?.getTime(),
            assigneeModified:
              !!modifications.assigneeId &&
              modifications.assigneeId !== suggestion.suggestedAssigneeLinearId,
          }
        : undefined,
      createdExternalTaskId: result.externalTaskId,
      createdExternalTaskKey: result.externalTaskKey,
      sourceMeetingId: suggestion.sourceMeetingId ?? undefined,
      assigneeUserId: finalAssigneeUserId ?? undefined,
    });

    return result;
  }

  async reject(input: RejectSuggestionInput): Promise<void> {
    const suggestion = await this.getSuggestion(input.suggestionId, input.organizationId);

    if (!suggestion) {
      throw new NotFoundException(`Suggestion ${input.suggestionId} not found`);
    }

    if (suggestion.status !== 'PENDING') {
      throw new Error(`Suggestion is not pending (status: ${suggestion.status})`);
    }

    // Record rejection feedback for preference learning
    await this.recordFeedback(
      suggestion,
      { suggestionId: input.suggestionId, userId: input.userId },
      'rejected',
    );

    await this.drizzle.db
      .update(taskSuggestions)
      .set({
        status: 'REJECTED',
        reviewedAt: new Date(),
        reviewedByUserId: input.userId,
        rejectionReason: input.reason,
      })
      .where(eq(taskSuggestions.id, input.suggestionId));

    await this.logAction(
      input.suggestionId,
      'rejected',
      input.userId,
      'user',
      'PENDING',
      'REJECTED',
      { reason: input.reason },
    );

    await this.recordTrustOutcome(suggestion, input.userId, 'dismissed', {
      rejectionProvided: Boolean(input.reason?.trim()),
    });

    // Publish context event for graph storage
    void this.contextPublisher.publishSuggestionReviewed({
      suggestionId: suggestion.id,
      organizationId: suggestion.organizationId,
      userId: input.userId,
      action: 'rejected',
      suggestionType: suggestion.type,
      originalConfidence: suggestion.confidence,
      rejectionReason: input.reason,
      sourceMeetingId: suggestion.sourceMeetingId ?? undefined,
    });

    this.logger.log(`Suggestion ${input.suggestionId} rejected by ${input.userId}`);
  }

  private async execute(
    suggestion: typeof taskSuggestions.$inferSelect,
    input: ApproveSuggestionInput,
  ): Promise<SuggestionExecutionResult> {
    const providerType = await this.taskDestination.resolveExecutionProvider(
      suggestion.organizationId,
      suggestion.providerType,
    );
    const result = await this.externalTasks.getProviderForSuggestion(
      suggestion.organizationId,
      providerType,
      providerType === 'COLLABUTE' ? null : suggestion.connectionId,
    );

    if (!result) {
      return {
        success: false,
        error: `No ${providerType} connection found. Please connect your ${providerType} workspace in Settings.`,
      };
    }

    const { provider, connection } = result;

    try {
      switch (suggestion.type) {
        case 'CREATE_TASK': {
          const title = input.modifications?.title || suggestion.suggestedTitle || suggestion.title;
          const description =
            input.modifications?.description || suggestion.suggestedDescription || '';
          const assigneeExternalId =
            providerType === 'COLLABUTE'
              ? undefined
              : (input.modifications?.assigneeId ??
                suggestion.suggestedAssigneeLinearId ??
                undefined);
          const assigneeUserId =
            providerType === 'COLLABUTE'
              ? (input.modifications?.assigneeId ?? undefined)
              : undefined;

          const projectId =
            providerType === 'COLLABUTE'
              ? undefined
              : (suggestion.targetProjectId ?? connection.defaultProjectId);
          if (providerType !== 'COLLABUTE' && !projectId) {
            return {
              success: false,
              error: 'No Linear team configured. Please set a default team in Settings.',
            };
          }

          const created = await provider.createTask({
            title,
            description,
            priority: input.modifications?.priority ?? suggestion.suggestedPriority ?? undefined,
            assigneeExternalId,
            assigneeUserId,
            dueDate: input.modifications?.dueDate ?? suggestion.suggestedDueDate ?? undefined,
            projectId: projectId ?? undefined,
          });
          const internalTaskId = await this.linkExecutedProviderTask(
            suggestion.organizationId,
            connection,
            created,
            {
              meetingId: suggestion.sourceMeetingId,
              suggestionId: suggestion.id,
              segmentId: suggestion.sourceSegmentId,
              startTime: suggestion.sourceStartTime,
            },
          );

          this.logger.log(`Created task ${created.externalKey} from suggestion ${suggestion.id}`);

          return {
            success: true,
            ...(internalTaskId ? { internalTaskId } : {}),
            externalTaskId: created.externalId,
            externalTaskKey: created.externalKey,
            externalTaskUrl: created.externalUrl,
          };
        }

        case 'UPDATE_TASK':
        case 'CHANGE_STATUS':
        case 'CHANGE_PRIORITY':
        case 'UPDATE_DUE_DATE': {
          if (!suggestion.targetExternalTaskId) {
            return {
              success: false,
              error: 'No target task specified for update',
            };
          }

          const updates: Record<string, unknown> = {};
          if (suggestion.proposedChanges) {
            for (const change of suggestion.proposedChanges) {
              updates[change.field] = change.newValue;
            }
          }

          // Apply user modifications
          if (input.modifications) {
            if (input.modifications.title) updates.title = input.modifications.title;
            if (input.modifications.description)
              updates.description = input.modifications.description;
            if (input.modifications.priority) updates.priority = input.modifications.priority;
            if (input.modifications.dueDate) updates.dueDate = input.modifications.dueDate;
            if (input.modifications.assigneeId) {
              updates.assigneeExternalId = input.modifications.assigneeId;
            }
          }

          if (updates.assigneeExternalId === undefined && suggestion.suggestedAssigneeLinearId) {
            updates.assigneeExternalId = suggestion.suggestedAssigneeLinearId;
          }

          const updated = await provider.updateTask(suggestion.targetExternalTaskId, updates);
          const internalTaskId = await this.linkExecutedProviderTask(
            suggestion.organizationId,
            connection,
            updated,
          );

          this.logger.log(`Updated task ${updated.externalKey} from suggestion ${suggestion.id}`);

          return {
            success: true,
            ...(internalTaskId ? { internalTaskId } : {}),
            externalTaskId: updated.externalId,
            externalTaskKey: updated.externalKey,
          };
        }

        default:
          return {
            success: false,
            error: `Unsupported suggestion type: ${suggestion.type}`,
          };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to execute suggestion ${suggestion.id}: ${message}`);
      return {
        success: false,
        error: message,
      };
    }
  }

  /**
   * Link a completed provider mutation to Collabute's canonical task row.
   * A cache outage must not turn an already-completed external mutation into
   * a retryable failure (CREATE retries could duplicate the provider task).
   */
  private async linkExecutedProviderTask(
    organizationId: string,
    connection: TaskProviderConnection,
    task: NormalizedTask,
    source?: TaskSourceLink,
  ): Promise<string | undefined> {
    try {
      const cached = await this.externalTasks.cacheProviderTask(
        organizationId,
        connection,
        task,
        source,
      );
      return cached.id;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Provider task ${task.externalKey} succeeded but canonical cache linkage failed: ${message}`,
        error instanceof Error ? error.stack : undefined,
      );

      // Reconciliation is deliberately fire-and-forget: the provider mutation
      // is already complete and its execution outcome must remain successful.
      void this.externalTasks
        .syncFromProvider(organizationId, connection.providerType, {
          projectId: task.projectId,
          fullSync: false,
        })
        .catch((syncError) =>
          this.logger.warn(
            `Failed to schedule reconciliation for provider task ${task.externalKey}: ${syncError instanceof Error ? syncError.message : String(syncError)}`,
          ),
        );

      return undefined;
    }
  }

  private async getSuggestion(id: string, organizationId: string) {
    const [suggestion] = await this.drizzle.db
      .select()
      .from(taskSuggestions)
      .where(and(eq(taskSuggestions.id, id), eq(taskSuggestions.organizationId, organizationId)))
      .limit(1);
    return suggestion;
  }

  private async updateStatus(
    suggestionId: string,
    previousStatus: SuggestionStatus,
    newStatus: SuggestionStatus,
    userId: string,
    action: string,
    metadata?: Record<string, unknown>,
    execution?: { executedAt: Date; executionResult: SuggestionExecutionResult },
  ) {
    await this.drizzle.db
      .update(taskSuggestions)
      .set({
        status: newStatus,
        reviewedAt: new Date(),
        reviewedByUserId: userId,
        ...execution,
      })
      .where(eq(taskSuggestions.id, suggestionId));

    await this.logAction(suggestionId, action, userId, 'user', previousStatus, newStatus, metadata);
  }

  private async logAction(
    suggestionId: string,
    action: string,
    actorUserId: string | null,
    actorType: string,
    previousStatus: SuggestionStatus,
    newStatus: SuggestionStatus,
    metadata?: Record<string, unknown>,
  ) {
    await this.drizzle.db.insert(suggestionAuditLog).values({
      suggestionId,
      action,
      actorUserId,
      actorType,
      previousStatus,
      newStatus,
      metadata,
    });
  }

  /**
   * Record feedback for preference learning
   * Tracks what the AI suggested vs what the user actually approved
   */
  private async createTaskApprovedInboxNotification(
    userId: string,
    organizationId: string,
    internalTaskId: string,
    externalTaskId: string,
    externalTaskKey: string,
    taskTitle: string,
    providerName: string,
  ): Promise<void> {
    try {
      const content = await this.notificationGenerator.generateTaskUpdateNotification({
        taskTitle,
        taskKey: externalTaskKey,
        action: 'approved',
        providerName,
      });

      await this.inboxClient.createAndEmitNotification({
        userId,
        organizationId,
        category: 'TICKET_UPDATE',
        type: 'TASK_APPROVED',
        title: content.title,
        description: content.description,
        sourceType: 'EXTERNAL_TASK',
        sourceId: internalTaskId,
        actionUrl: undefined, // Could link to Linear if we have URL
        metadata: {
          providerExternalTaskId: externalTaskId,
          providerExternalTaskKey: externalTaskKey,
          providerName,
        },
      });
    } catch (error) {
      this.logger.warn('Failed to create task approved inbox notification', error);
    }
  }

  private async recordFeedback(
    suggestion: typeof taskSuggestions.$inferSelect,
    input: {
      suggestionId: string;
      userId: string;
      modifications?: ApproveSuggestionInput['modifications'];
    },
    action: 'approved' | 'rejected',
  ): Promise<void> {
    try {
      const modifications = input.modifications;
      const originalAssigneeId = await this.resolveSuggestedAssigneeUserId(suggestion);
      const finalAssigneeId = modifications?.assigneeId
        ? await this.resolvePlatformAssigneeUserId(
            suggestion.organizationId,
            modifications.assigneeId,
          )
        : originalAssigneeId;

      // Determine final values (either modified or original)
      const finalTitle = modifications?.title ?? suggestion.suggestedTitle;
      const finalDescription = modifications?.description ?? suggestion.suggestedDescription;
      const finalPriority = modifications?.priority ?? suggestion.suggestedPriority;
      const finalDueDate = modifications?.dueDate ?? suggestion.suggestedDueDate;

      // Calculate diff flags
      const titleModified =
        !!modifications?.title && modifications.title !== suggestion.suggestedTitle;
      const descriptionModified =
        !!modifications?.description &&
        modifications.description !== suggestion.suggestedDescription;
      const priorityModified =
        !!modifications?.priority && modifications.priority !== suggestion.suggestedPriority;
      const dueDateModified =
        !!modifications?.dueDate &&
        modifications.dueDate?.getTime() !== suggestion.suggestedDueDate?.getTime();
      const assigneeModified =
        !!modifications?.assigneeId &&
        modifications.assigneeId !== suggestion.suggestedAssigneeLinearId;

      await this.drizzle.db.insert(suggestionFeedback).values({
        suggestionId: input.suggestionId,

        // Original AI values
        originalTitle: suggestion.suggestedTitle,
        originalDescription: suggestion.suggestedDescription,
        originalPriority: suggestion.suggestedPriority,
        originalDueDate: suggestion.suggestedDueDate,
        originalConfidence: suggestion.confidence,
        originalAssigneeId,
        originalAssigneeName: suggestion.suggestedAssigneeName,

        // Final user-modified values
        finalTitle,
        finalDescription,
        finalPriority,
        finalDueDate,
        finalAssigneeId,

        // Diff flags
        titleModified,
        descriptionModified,
        priorityModified,
        dueDateModified,
        assigneeModified,

        action,
        userId: input.userId,
        organizationId: suggestion.organizationId,
      });

      this.logger.debug(
        `Recorded feedback for suggestion ${input.suggestionId}: ${action}` +
          (titleModified || priorityModified || dueDateModified || assigneeModified
            ? ` (modified: ${[
                titleModified && 'title',
                priorityModified && 'priority',
                dueDateModified && 'dueDate',
                assigneeModified && 'assignee',
              ]
                .filter(Boolean)
                .join(', ')})`
            : ''),
      );
    } catch (error) {
      // Don't fail the main operation if feedback recording fails
      this.logger.error(
        `Failed to record feedback for suggestion ${input.suggestionId}: ${
          error instanceof Error ? error.message : 'Unknown error'
        }`,
      );
    }
  }

  private async recordTrustOutcome(
    suggestion: typeof taskSuggestions.$inferSelect,
    userId: string,
    outcome: TrustOutcome,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    await this.gatewayMemory.recordTrustOutcome({
      userId,
      organizationId: suggestion.organizationId,
      outcome,
      actionKind: `task_suggestion.${suggestion.type.toLowerCase()}`,
      surface: 'task_suggestions',
      toolRisk: 'mutate_external',
      provider: suggestion.providerType ?? undefined,
      targetType: 'task_suggestion',
      targetId: suggestion.id,
      autoExecuted: false,
      metadata: {
        suggestionType: suggestion.type,
        sourceType: suggestion.sourceType,
        revisionCount: suggestion.revisionCount ?? 0,
        ...metadata,
      },
    });
  }

  private getApprovalTrustOutcome(
    suggestion: typeof taskSuggestions.$inferSelect,
    modifications: ApproveSuggestionInput['modifications'] | undefined,
  ): TrustOutcome {
    if ((suggestion.revisionCount ?? 0) > 0) {
      return 'edited';
    }

    return this.countApprovalModificationFields(suggestion, modifications) > 0
      ? 'edited'
      : 'accepted';
  }

  private countApprovalModificationFields(
    suggestion: typeof taskSuggestions.$inferSelect,
    modifications: ApproveSuggestionInput['modifications'] | undefined,
  ): number {
    if (!modifications) {
      return 0;
    }

    return [
      !!modifications.title && modifications.title !== suggestion.suggestedTitle,
      !!modifications.description && modifications.description !== suggestion.suggestedDescription,
      !!modifications.priority && modifications.priority !== suggestion.suggestedPriority,
      !!modifications.dueDate &&
        modifications.dueDate?.getTime() !== suggestion.suggestedDueDate?.getTime(),
      !!modifications.assigneeId &&
        modifications.assigneeId !== suggestion.suggestedAssigneeLinearId,
    ].filter(Boolean).length;
  }

  private async resolveFinalAssigneeUserId(
    suggestion: typeof taskSuggestions.$inferSelect,
    modifications: ApproveSuggestionInput['modifications'] | undefined,
  ): Promise<string | null> {
    if (modifications?.assigneeId) {
      return this.resolvePlatformAssigneeUserId(
        suggestion.organizationId,
        modifications.assigneeId,
      );
    }

    return this.resolveSuggestedAssigneeUserId(suggestion);
  }

  private async resolveSuggestedAssigneeUserId(
    suggestion: typeof taskSuggestions.$inferSelect,
  ): Promise<string | null> {
    if (suggestion.suggestedAssigneeId) {
      return suggestion.suggestedAssigneeId;
    }

    return this.resolvePlatformAssigneeUserId(
      suggestion.organizationId,
      suggestion.suggestedAssigneeLinearId,
    );
  }

  private async resolvePlatformAssigneeUserId(
    organizationId: string,
    linearUserId: string | null | undefined,
  ): Promise<string | null> {
    if (!linearUserId) {
      return null;
    }

    return this.linearUserMatcher.findPlatformUserByLinearUser(organizationId, linearUserId);
  }
}
