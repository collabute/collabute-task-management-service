import { pgTable, text, timestamp, real, index } from 'drizzle-orm/pg-core';
import { taskStatusEnum, taskPriorityEnum } from './enums';

// Read-only reference to users table (owned by API Gateway/Auth)
export const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// Read-only reference to members table (owned by API Gateway/Auth)
export const members = pgTable('members', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  organizationId: text('organization_id').notNull(),
  role: text('role').notNull().default('member'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// Read-only reference to organizations table (owned by API Gateway/Auth)
export const organizations = pgTable('organizations', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// Read-only reference to tasks table (owned by Meeting Service)
export const tasks = pgTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    description: text('description'),
    extractedText: text('extracted_text'),
    confidence: real('confidence'),
    status: taskStatusEnum('status').notNull().default('PENDING'),
    priority: taskPriorityEnum('priority').notNull().default('MEDIUM'),
    dueDate: timestamp('due_date', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    meetingId: text('meeting_id').notNull(),
    assigneeId: text('assignee_id'),
    createdById: text('created_by_id'),
  },
  (table) => [
    index('tasks_meeting_id_idx').on(table.meetingId),
    index('tasks_assignee_id_idx').on(table.assigneeId),
  ],
);

// Read-only reference to meetings table (owned by Meeting Service)
export const meetings = pgTable('meetings', {
  id: text('id').primaryKey(),
  title: text('title'),
  organizationId: text('organization_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});
