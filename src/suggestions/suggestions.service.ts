import { Injectable, Logger } from '@nestjs/common';
import { eq, and, desc, sql } from 'drizzle-orm';
import { DrizzleService } from '../database/drizzle.service';
import { taskSuggestions, type SuggestionStatus } from '../database/schema';
import type {
  ListSuggestionsInput,
  SuggestionWithDetails,
} from './suggestion.types';

@Injectable()
export class SuggestionsService {
  private readonly logger = new Logger(SuggestionsService.name);

  constructor(private readonly drizzle: DrizzleService) {}

  async list(input: ListSuggestionsInput): Promise<SuggestionWithDetails[]> {
    const conditions = [
      eq(taskSuggestions.organizationId, input.organizationId),
    ];

    if (input.userId) {
      conditions.push(eq(taskSuggestions.createdForUserId, input.userId));
    }

    if (input.status) {
      conditions.push(eq(taskSuggestions.status, input.status));
    }

    if (input.meetingId) {
      conditions.push(eq(taskSuggestions.sourceMeetingId, input.meetingId));
    }

    const results = await this.drizzle.db
      .select()
      .from(taskSuggestions)
      .where(and(...conditions))
      .orderBy(desc(taskSuggestions.createdAt))
      .limit(input.limit || 50)
      .offset(input.offset || 0);

    return results.map((r) => ({
      id: r.id,
      type: r.type,
      status: r.status,
      title: r.title,
      description: r.description,
      confidence: r.confidence,
      sourceType: r.sourceType,
      sourceMeetingId: r.sourceMeetingId,
      sourceContext: r.sourceContext,
      suggestedTitle: r.suggestedTitle,
      suggestedDescription: r.suggestedDescription,
      suggestedPriority: r.suggestedPriority,
      suggestedDueDate: r.suggestedDueDate,
      targetExternalTaskId: r.targetExternalTaskId,
      proposedChanges: r.proposedChanges,
      providerType: r.providerType,
      connectionId: r.connectionId,
      targetProjectId: r.targetProjectId,
      expiresAt: r.expiresAt,
      createdAt: r.createdAt,
      // Phase 1: Enhanced fields
      confidenceFactors: r.confidenceFactors,
      suggestedAssigneeLinearId: r.suggestedAssigneeLinearId,
      suggestedAssigneeName: r.suggestedAssigneeName,
      rawDueDateExpression: r.rawDueDateExpression,
      duplicateOf: r.duplicateOf,
      duplicateIndicator: r.duplicateIndicator,
      // Phase 2: Contextual enrichment
      relatedExternalTaskIds: r.relatedExternalTaskIds,
      relatedExternalTaskKeys: r.relatedExternalTaskKeys,
      inferredLabels: r.inferredLabels,
      // Phase 2: Triage metadata
      triageTier: r.triageTier as SuggestionWithDetails['triageTier'],
      triageReason: r.triageReason,
      triageScore: r.triageScore,
      triagedAt: r.triagedAt,
    }));
  }

  async getById(id: string): Promise<SuggestionWithDetails | null> {
    const [suggestion] = await this.drizzle.db
      .select()
      .from(taskSuggestions)
      .where(eq(taskSuggestions.id, id))
      .limit(1);

    if (!suggestion) return null;

    return {
      id: suggestion.id,
      type: suggestion.type,
      status: suggestion.status,
      title: suggestion.title,
      description: suggestion.description,
      confidence: suggestion.confidence,
      sourceType: suggestion.sourceType,
      sourceMeetingId: suggestion.sourceMeetingId,
      sourceContext: suggestion.sourceContext,
      suggestedTitle: suggestion.suggestedTitle,
      suggestedDescription: suggestion.suggestedDescription,
      suggestedPriority: suggestion.suggestedPriority,
      suggestedDueDate: suggestion.suggestedDueDate,
      targetExternalTaskId: suggestion.targetExternalTaskId,
      proposedChanges: suggestion.proposedChanges,
      providerType: suggestion.providerType,
      connectionId: suggestion.connectionId,
      targetProjectId: suggestion.targetProjectId,
      expiresAt: suggestion.expiresAt,
      createdAt: suggestion.createdAt,
      // Phase 1: Enhanced fields
      confidenceFactors: suggestion.confidenceFactors,
      suggestedAssigneeLinearId: suggestion.suggestedAssigneeLinearId,
      suggestedAssigneeName: suggestion.suggestedAssigneeName,
      rawDueDateExpression: suggestion.rawDueDateExpression,
      duplicateOf: suggestion.duplicateOf,
      duplicateIndicator: suggestion.duplicateIndicator,
      // Phase 2: Contextual enrichment
      relatedExternalTaskIds: suggestion.relatedExternalTaskIds,
      relatedExternalTaskKeys: suggestion.relatedExternalTaskKeys,
      inferredLabels: suggestion.inferredLabels,
      // Phase 2: Triage metadata
      triageTier: suggestion.triageTier as SuggestionWithDetails['triageTier'],
      triageReason: suggestion.triageReason,
      triageScore: suggestion.triageScore,
      triagedAt: suggestion.triagedAt,
    };
  }

  async getPendingCount(
    organizationId: string,
    userId?: string,
  ): Promise<number> {
    const conditions = [
      eq(taskSuggestions.organizationId, organizationId),
      eq(taskSuggestions.status, 'PENDING'),
    ];

    if (userId) {
      conditions.push(eq(taskSuggestions.createdForUserId, userId));
    }

    const [result] = await this.drizzle.db
      .select({ count: sql<number>`count(*)::int` })
      .from(taskSuggestions)
      .where(and(...conditions));

    return result?.count || 0;
  }

  async expireOldSuggestions(): Promise<number> {
    const result = await this.drizzle.db
      .update(taskSuggestions)
      .set({ status: 'EXPIRED' })
      .where(
        and(
          eq(taskSuggestions.status, 'PENDING'),
          sql`${taskSuggestions.expiresAt} < NOW()`,
        ),
      );

    const count = result.rowCount || 0;
    if (count > 0) {
      this.logger.log(`Expired ${count} old suggestions`);
    }
    return count;
  }

  /**
   * Transform a CREATE_TASK suggestion to UPDATE_TASK targeting an existing issue.
   * Used when a duplicate is detected and user chooses to update the existing task.
   */
  async transformToUpdate(
    suggestionId: string,
    targetExternalTaskKey: string,
  ): Promise<SuggestionWithDetails | null> {
    // First get the current suggestion
    const existing = await this.getById(suggestionId);
    if (!existing) {
      this.logger.warn(`Suggestion ${suggestionId} not found for transform`);
      return null;
    }

    if (existing.status !== 'PENDING') {
      this.logger.warn(
        `Cannot transform suggestion ${suggestionId} - status is ${existing.status}`,
      );
      return existing;
    }

    // Update the suggestion to be an UPDATE_TASK type
    const [updated] = await this.drizzle.db
      .update(taskSuggestions)
      .set({
        type: 'UPDATE_TASK',
        // Store the key as the target - the executor will resolve the actual ID
        targetExternalTaskId: targetExternalTaskKey,
        // Clear duplicate indicator since user has made their choice
        duplicateIndicator: null,
      })
      .where(eq(taskSuggestions.id, suggestionId))
      .returning();

    if (!updated) {
      this.logger.error(`Failed to update suggestion ${suggestionId}`);
      return null;
    }

    this.logger.log(
      `Transformed suggestion ${suggestionId} to UPDATE_TASK targeting ${targetExternalTaskKey}`,
    );

    return this.getById(suggestionId);
  }
}
