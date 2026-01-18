import { index, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { createId } from './utils';

// Comments from external task providers (Linear, Jira, etc.)
export const externalTaskComments = pgTable(
  'external_task_comments',
  {
    id: text('id').primaryKey().$defaultFn(createId),

    // External provider info
    externalId: text('external_id').notNull(),
    externalTaskId: text('external_task_id').notNull(), // FK to external_tasks
    externalUserId: text('external_user_id'), // Provider user ID
    externalUserName: text('external_user_name'), // For display

    // Comment content
    body: text('body').notNull(),
    bodyHtml: text('body_html'), // If provider sends HTML

    // Timestamps from provider
    externalCreatedAt: timestamp('external_created_at', { withTimezone: true }),
    externalUpdatedAt: timestamp('external_updated_at', { withTimezone: true }),

    // Sync tracking
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true })
      .notNull()
      .defaultNow(),

    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),

    // Mapped Collabute user (if matched)
    userId: text('user_id'),
  },
  (table) => ({
    externalTaskIdx: index('external_task_comments_task_idx').on(
      table.externalTaskId,
    ),
    externalIdIdx: index('external_task_comments_external_id_idx').on(
      table.externalId,
    ),
    userIdx: index('external_task_comments_user_idx').on(table.userId),
  }),
);

export type ExternalTaskComment = typeof externalTaskComments.$inferSelect;
export type NewExternalTaskComment = typeof externalTaskComments.$inferInsert;
