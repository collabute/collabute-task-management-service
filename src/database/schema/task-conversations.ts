import { pgTable, text, timestamp, index } from 'drizzle-orm/pg-core';
import { type InferSelectModel } from 'drizzle-orm';
import { createId } from './utils';

/**
 * Persisted AI chat messages scoped to a task.
 * Each row is a single user or assistant turn.
 * Follows the same pattern as meeting_conversations in the meeting service.
 */
export const taskConversations = pgTable(
  'task_conversations',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    taskId: text('task_id').notNull(), // FK → external_tasks.id
    userId: text('user_id').notNull(),
    role: text('role').notNull().$type<'user' | 'assistant'>(),
    content: text('content').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    taskIdIdx: index('task_conversations_task_id_idx').on(table.taskId),
    userIdIdx: index('task_conversations_user_id_idx').on(table.userId),
    taskUserIdx: index('task_conversations_task_user_idx').on(table.taskId, table.userId),
  }),
);

export type TaskConversation = InferSelectModel<typeof taskConversations>;
