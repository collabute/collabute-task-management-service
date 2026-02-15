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

// Task Provider enums
export const taskProviderTypeEnum = pgEnum('TaskProviderType', [
  'LINEAR',
  'JIRA',
  'ASANA',
  'MONDAY',
]);

export const normalizedTaskStatusEnum = pgEnum('NormalizedTaskStatus', [
  'BACKLOG',
  'TODO',
  'IN_PROGRESS',
  'IN_REVIEW',
  'DONE',
  'CANCELLED',
]);

export const normalizedTaskPriorityEnum = pgEnum('NormalizedTaskPriority', [
  'NONE',
  'LOW',
  'MEDIUM',
  'HIGH',
  'URGENT',
]);

export const suggestionTypeEnum = pgEnum('SuggestionType', [
  'CREATE_TASK',
  'UPDATE_TASK',
  'CHANGE_STATUS',
  'CHANGE_PRIORITY',
  'UPDATE_DUE_DATE',
  'ASSIGN_TASK',
  'ADD_COMMENT',
  'LINK_TASKS',
]);

export const suggestionStatusEnum = pgEnum('SuggestionStatus', [
  'PENDING',
  'APPROVED',
  'REJECTED',
  'EXPIRED',
  'EXECUTED',
  'FAILED',
]);

// TypeScript types from enums
export type LinearSyncStatus = (typeof linearSyncStatusEnum.enumValues)[number];
export type TaskStatus = (typeof taskStatusEnum.enumValues)[number];
export type TaskPriority = (typeof taskPriorityEnum.enumValues)[number];
export type TaskProviderType = (typeof taskProviderTypeEnum.enumValues)[number];
export type NormalizedTaskStatus =
  (typeof normalizedTaskStatusEnum.enumValues)[number];
export type NormalizedTaskPriority =
  (typeof normalizedTaskPriorityEnum.enumValues)[number];
export type SuggestionType = (typeof suggestionTypeEnum.enumValues)[number];
export type SuggestionStatus = (typeof suggestionStatusEnum.enumValues)[number];
