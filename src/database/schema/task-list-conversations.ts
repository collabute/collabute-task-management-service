import { pgTable, text, timestamp, index } from 'drizzle-orm/pg-core';
import { type InferSelectModel } from 'drizzle-orm';
import { createId } from './utils';

/**
 * Persisted AI chat messages for the task-list-level co-pilot.
 * Unlike task_conversations, these are not scoped to a specific task —
 * they represent the user's general task queue conversations.
 */
export const taskListConversations = pgTable(
  'task_list_conversations',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    userId: text('user_id').notNull(),
    role: text('role').notNull().$type<'user' | 'assistant'>(),
    content: text('content').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    userIdIdx: index('task_list_conversations_user_id_idx').on(table.userId),
    createdAtIdx: index('task_list_conversations_created_at_idx').on(
      table.createdAt,
    ),
  }),
);

export type TaskListConversation = InferSelectModel<
  typeof taskListConversations
>;
