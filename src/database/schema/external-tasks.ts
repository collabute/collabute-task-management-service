import { sql, type InferSelectModel } from 'drizzle-orm';
import {
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import {
  taskProviderTypeEnum,
  normalizedTaskStatusEnum,
  normalizedTaskPriorityEnum,
} from './enums';
import { createId } from './utils';

// Cached external tasks from providers (Linear issues, Jira tickets, etc.)
export const externalTasks = pgTable(
  'external_tasks',
  {
    id: text('id').primaryKey().$defaultFn(createId),

    providerType: taskProviderTypeEnum('provider_type').notNull(),
    connectionId: text('connection_id').notNull(),

    externalId: text('external_id').notNull(),
    externalKey: text('external_key').notNull(),
    externalUrl: text('external_url').notNull(),

    title: text('title').notNull(),
    description: text('description'),

    status: normalizedTaskStatusEnum('status').notNull(),
    priority: normalizedTaskPriorityEnum('priority').notNull().default('NONE'),

    assigneeUserId: text('assignee_user_id'),
    assigneeExternalId: text('assignee_external_id'),
    assigneeName: text('assignee_name'),
    assigneeAvatarUrl: text('assignee_avatar_url'),
    reporterExternalId: text('reporter_external_id'),

    dueDate: timestamp('due_date', { withTimezone: true }),
    dueSoonReminderSentAt: timestamp('due_soon_reminder_sent_at', { withTimezone: true }),
    overdueReminderSentAt: timestamp('overdue_reminder_sent_at', { withTimezone: true }),

    projectId: text('project_id'),
    projectName: text('project_name'),

    providerMetadata: jsonb('provider_metadata').$type<Record<string, unknown>>(),

    syncDirection: text('sync_direction')
      .$type<'inbound' | 'outbound' | 'bidirectional'>()
      .notNull()
      .default('inbound'),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }).notNull(),
    syncVersion: integer('sync_version').notNull().default(1),

    internalTaskId: text('internal_task_id'),

    // Where the ticket came from, for the meeting trail. Set when Collabute
    // files the ticket from a meeting follow-up or smart action.
    sourceMeetingId: text('source_meeting_id'),
    sourceSuggestionId: text('source_suggestion_id'),
    sourceActionId: text('source_action_id'),
    sourceSegmentId: text('source_segment_id'),
    // Seconds from the start of the meeting.
    sourceStartTime: real('source_start_time'),

    externalCreatedAt: timestamp('external_created_at', { withTimezone: true }),
    externalUpdatedAt: timestamp('external_updated_at', { withTimezone: true }),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),

    organizationId: text('organization_id').notNull(),
  },
  (table) => ({
    externalIdUnique: unique('external_tasks_connection_external_id').on(
      table.connectionId,
      table.externalId,
    ),
    orgIdIdx: index('external_tasks_org_id_idx').on(table.organizationId),
    connectionIdIdx: index('external_tasks_connection_id_idx').on(table.connectionId),
    statusIdx: index('external_tasks_status_idx').on(table.status),
    assigneeIdx: index('external_tasks_assignee_idx').on(table.assigneeUserId),
    internalTaskIdx: index('external_tasks_internal_task_idx').on(table.internalTaskId),
    externalKeyIdx: index('external_tasks_external_key_idx').on(table.externalKey),
    orgSourceMeetingIdx: index('external_tasks_org_source_meeting_idx').on(
      table.organizationId,
      table.sourceMeetingId,
    ),
    // One ticket per meeting smart action (gateway migration 0123).
    orgSourceActionUnique: uniqueIndex('external_tasks_org_source_action_unique')
      .on(table.organizationId, table.sourceActionId)
      .where(sql`${table.sourceActionId} is not null`),
    // Composite index for the primary filtered query pattern
    orgStatusUpdatedIdx: index('external_tasks_org_status_updated_idx').on(
      table.organizationId,
      table.status,
      table.externalUpdatedAt,
    ),
    orgProjectIdx: index('external_tasks_org_project_idx').on(
      table.organizationId,
      table.projectId,
    ),
  }),
);

export type ExternalTask = InferSelectModel<typeof externalTasks>;
