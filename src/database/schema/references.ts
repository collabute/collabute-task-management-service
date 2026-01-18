import { pgTable, text, timestamp, real, index } from 'drizzle-orm/pg-core';
import { taskStatusEnum, taskPriorityEnum } from './enums';

// Read-only reference to user table (owned by API Gateway/Auth)
// Note: Table is 'user' (singular), variable exported as 'users' to match gateway export
export const users = pgTable('user', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// Read-only reference to member table (owned by API Gateway/Auth)
// Note: Table is 'member' (singular), variable exported as 'members' to match gateway export
export const members = pgTable('member', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  organizationId: text('organization_id').notNull(),
  role: text('role').notNull().default('member'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// Read-only reference to organization table (owned by API Gateway/Auth)
// Note: Table is 'organization' (singular), variable exported as 'organizations' to match gateway export
export const organizations = pgTable('organization', {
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
