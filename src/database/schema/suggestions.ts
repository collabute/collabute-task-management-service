import { relations } from 'drizzle-orm';
import { boolean, index, integer, jsonb, pgTable, real, text, timestamp } from 'drizzle-orm/pg-core';
import { init } from '@paralleldrive/cuid2';
import {
  taskProviderTypeEnum,
  normalizedTaskPriorityEnum,
  suggestionTypeEnum,
  suggestionStatusEnum,
} from './enums';
import { organizations, users, tasks, meetings } from './references';
import { externalTasks } from './external-tasks';
import { taskProviderConnections } from './task-providers';

// Helper for generating unique IDs
const createId = init({ length: 24 });

// Types for enhanced suggestion fields
export interface ConfidenceFactors {
  explicitAssignment: number; // 0-1: "John, can you..." = high
  agreementSignals: number; // 0-1: "sounds good", "agreed"
  negationSignals: number; // 0-1: "actually, let's not" = low
  actionLanguageStrength: number; // 0-1: "we need to" vs "we could"
  specificity: number; // 0-1: Has clear deliverable
}

export interface InferredLabel {
  type: 'task_type' | 'component' | 'area' | 'custom';
  value: string;
  confidence: number;
}

export interface DuplicateIndicator {
  likelyDuplicate: boolean;
  matchingIssueKey?: string;
  matchingIssueId?: string;
  similarityScore: number;
  recommendation: 'create' | 'update' | 'skip';
}

// AI-generated task suggestions
export const taskSuggestions = pgTable(
  'task_suggestions',
  {
    id: text('id').primaryKey().$defaultFn(createId),

    type: suggestionTypeEnum('type').notNull(),
    status: suggestionStatusEnum('status').notNull().default('PENDING'),

    // What triggered this suggestion
    sourceType: text('source_type').notNull(), // 'meeting', 'calendar', 'manual'
    sourceMeetingId: text('source_meeting_id'),
    sourceContext: text('source_context'), // Relevant transcript snippet
    sourceSegmentId: text('source_segment_id'),
    sourceStartTime: real('source_start_time'),
    sourceEndTime: real('source_end_time'),

    // The suggestion content
    title: text('title').notNull(), // Human-readable summary
    description: text('description'), // AI explanation of why this is suggested

    // For CREATE_TASK suggestions
    suggestedTitle: text('suggested_title'),
    suggestedDescription: text('suggested_description'),
    suggestedPriority: normalizedTaskPriorityEnum('suggested_priority'),
    suggestedDueDate: timestamp('suggested_due_date', { withTimezone: true }),
    suggestedAssigneeId: text('suggested_assignee_id'),

    // For UPDATE operations - target task
    targetExternalTaskId: text('target_external_task_id'),
    targetInternalTaskId: text('target_internal_task_id'),

    // What to change (for updates)
    proposedChanges: jsonb('proposed_changes').$type<
      Array<{
        field: string;
        oldValue: unknown;
        newValue: unknown;
      }>
    >(),

    // AI confidence (0.0 - 1.0)
    confidence: real('confidence').notNull().default(0.5),

    // Confidence breakdown (Phase 1)
    confidenceFactors: jsonb('confidence_factors').$type<ConfidenceFactors>(),

    // Assignee resolution (Phase 1)
    suggestedAssigneeLinearId: text('suggested_assignee_linear_id'),
    suggestedAssigneeName: text('suggested_assignee_name'),

    // Due date extraction (Phase 1)
    rawDueDateExpression: text('raw_due_date_expression'),

    // Latest AI-assisted revision metadata
    lastModifiedAt: timestamp('last_modified_at', { withTimezone: true }),
    lastModificationPrompt: text('last_modification_prompt'),
    revisionCount: integer('revision_count').notNull().default(0),

    // Deduplication (Phase 1)
    duplicateOf: text('duplicate_of'), // External task ID if duplicate
    duplicateIndicator: jsonb('duplicate_indicator').$type<DuplicateIndicator>(),

    // Related issues (Phase 2)
    relatedExternalTaskIds: jsonb('related_external_task_ids').$type<string[]>(),
    relatedExternalTaskKeys: jsonb('related_external_task_keys').$type<string[]>(),

    // Inferred labels (Phase 2)
    inferredLabels: jsonb('inferred_labels').$type<InferredLabel[]>(),

    // Triage metadata (Phase 2: Intelligent Task Triage)
    triageTier: text('triage_tier'), // 'critical' | 'should-do' | 'nice-to-have'
    triageReason: text('triage_reason'), // LLM explanation of tier assignment
    triageScore: real('triage_score'), // 0-1 urgency/impact composite score
    triagedAt: timestamp('triaged_at', { withTimezone: true }),

    // Provider targeting
    providerType: taskProviderTypeEnum('provider_type'),
    connectionId: text('connection_id'),
    targetProjectId: text('target_project_id'), // Linear team, Jira project

    // User action
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    reviewedByUserId: text('reviewed_by_user_id'),
    rejectionReason: text('rejection_reason'),

    // Execution tracking
    executedAt: timestamp('executed_at', { withTimezone: true }),
    executionResult: jsonb('execution_result').$type<{
      success: boolean;
      /** external_tasks.id */
      internalTaskId?: string;
      externalTaskId?: string;
      externalTaskKey?: string;
      externalTaskUrl?: string;
      error?: string;
    }>(),

    // Expiration
    expiresAt: timestamp('expires_at', { withTimezone: true }),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),

    organizationId: text('organization_id').notNull(),
    createdForUserId: text('created_for_user_id'), // Who should see this suggestion
  },
  (table) => ({
    statusIdx: index('task_suggestions_status_idx').on(table.status),
    orgStatusIdx: index('task_suggestions_org_status_idx').on(table.organizationId, table.status),
    userPendingIdx: index('task_suggestions_user_pending_idx').on(
      table.createdForUserId,
      table.status,
    ),
    meetingIdx: index('task_suggestions_meeting_idx').on(table.sourceMeetingId),
    expiresIdx: index('task_suggestions_expires_idx').on(table.expiresAt),
    typeIdx: index('task_suggestions_type_idx').on(table.type),
  }),
);

export const taskSuggestionsRelations = relations(taskSuggestions, ({ one }) => ({
  organization: one(organizations, {
    fields: [taskSuggestions.organizationId],
    references: [organizations.id],
  }),
  createdForUser: one(users, {
    fields: [taskSuggestions.createdForUserId],
    references: [users.id],
    relationName: 'suggestionRecipient',
  }),
  reviewedByUser: one(users, {
    fields: [taskSuggestions.reviewedByUserId],
    references: [users.id],
    relationName: 'suggestionReviewer',
  }),
  suggestedAssignee: one(users, {
    fields: [taskSuggestions.suggestedAssigneeId],
    references: [users.id],
    relationName: 'suggestedAssignee',
  }),
  sourceMeeting: one(meetings, {
    fields: [taskSuggestions.sourceMeetingId],
    references: [meetings.id],
  }),
  targetExternalTask: one(externalTasks, {
    fields: [taskSuggestions.targetExternalTaskId],
    references: [externalTasks.id],
  }),
  targetInternalTask: one(tasks, {
    fields: [taskSuggestions.targetInternalTaskId],
    references: [tasks.id],
  }),
  connection: one(taskProviderConnections, {
    fields: [taskSuggestions.connectionId],
    references: [taskProviderConnections.id],
  }),
}));

// Audit log for suggestion actions
export const suggestionAuditLog = pgTable(
  'suggestion_audit_log',
  {
    id: text('id').primaryKey().$defaultFn(createId),

    suggestionId: text('suggestion_id').notNull(),

    action: text('action').notNull(), // 'created', 'modified', 'approved', 'rejected', 'executed', 'expired'

    actorUserId: text('actor_user_id'), // null for system actions
    actorType: text('actor_type').notNull(), // 'user', 'system', 'ai'

    // Snapshot of state at time of action
    previousStatus: suggestionStatusEnum('previous_status'),
    newStatus: suggestionStatusEnum('new_status'),

    metadata: jsonb('metadata').$type<Record<string, unknown>>(),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    suggestionIdIdx: index('suggestion_audit_log_suggestion_id_idx').on(table.suggestionId),
    actorIdx: index('suggestion_audit_log_actor_idx').on(table.actorUserId),
    actionIdx: index('suggestion_audit_log_action_idx').on(table.action),
  }),
);

export const suggestionAuditLogRelations = relations(suggestionAuditLog, ({ one }) => ({
  suggestion: one(taskSuggestions, {
    fields: [suggestionAuditLog.suggestionId],
    references: [taskSuggestions.id],
  }),
  actor: one(users, {
    fields: [suggestionAuditLog.actorUserId],
    references: [users.id],
  }),
}));

// Feedback tracking for learning user preferences (Phase 3)
export const suggestionFeedback = pgTable(
  'suggestion_feedback',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    suggestionId: text('suggestion_id').notNull(),

    // Original AI values
    originalTitle: text('original_title'),
    originalDescription: text('original_description'),
    originalPriority: normalizedTaskPriorityEnum('original_priority'),
    originalDueDate: timestamp('original_due_date', { withTimezone: true }),
    originalConfidence: real('original_confidence'),
    originalAssigneeId: text('original_assignee_id'),
    originalAssigneeName: text('original_assignee_name'),

    // Final user-modified values
    finalTitle: text('final_title'),
    finalDescription: text('final_description'),
    finalPriority: normalizedTaskPriorityEnum('final_priority'),
    finalDueDate: timestamp('final_due_date', { withTimezone: true }),
    finalAssigneeId: text('final_assignee_id'),

    // Diff flags for quick analysis
    titleModified: boolean('title_modified').notNull().default(false),
    descriptionModified: boolean('description_modified').notNull().default(false),
    priorityModified: boolean('priority_modified').notNull().default(false),
    dueDateModified: boolean('due_date_modified').notNull().default(false),
    assigneeModified: boolean('assignee_modified').notNull().default(false),

    // User action
    action: text('action').notNull(), // 'approved' | 'rejected'

    // Context
    userId: text('user_id').notNull(),
    organizationId: text('organization_id').notNull(),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    suggestionIdIdx: index('suggestion_feedback_suggestion_id_idx').on(table.suggestionId),
    userIdIdx: index('suggestion_feedback_user_id_idx').on(table.userId),
    orgIdIdx: index('suggestion_feedback_org_id_idx').on(table.organizationId),
    actionIdx: index('suggestion_feedback_action_idx').on(table.action),
  }),
);

export const suggestionFeedbackRelations = relations(suggestionFeedback, ({ one }) => ({
  suggestion: one(taskSuggestions, {
    fields: [suggestionFeedback.suggestionId],
    references: [taskSuggestions.id],
  }),
  user: one(users, {
    fields: [suggestionFeedback.userId],
    references: [users.id],
  }),
  organization: one(organizations, {
    fields: [suggestionFeedback.organizationId],
    references: [organizations.id],
  }),
}));
