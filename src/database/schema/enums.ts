import { pgEnum } from 'drizzle-orm/pg-core';

// Linear sync status enum (owned by this service)
export const linearSyncStatusEnum = pgEnum('LinearSyncStatus', [
  'PENDING',
  'SYNCED',
  'FAILED',
]);

// Task enums (for reference tables)
export const taskStatusEnum = pgEnum('TaskStatus', [
  'PENDING',
  'IN_PROGRESS',
  'COMPLETED',
  'CANCELLED',
]);

export const taskPriorityEnum = pgEnum('TaskPriority', [
  'LOW',
  'MEDIUM',
  'HIGH',
  'URGENT',
]);

// TypeScript types from enums
export type LinearSyncStatus = (typeof linearSyncStatusEnum.enumValues)[number];
export type TaskStatus = (typeof taskStatusEnum.enumValues)[number];
export type TaskPriority = (typeof taskPriorityEnum.enumValues)[number];
