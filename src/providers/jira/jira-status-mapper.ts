import { NormalizedTaskStatus, NormalizedTaskPriority } from '../types/normalized-task.types';

/**
 * Jira uses statusCategory.key for reliable mapping across custom workflows.
 * Categories: 'new' | 'indeterminate' | 'done' | 'undefined'
 *
 * We also support mapping by common status names for webhook payloads
 * that may not include the category.
 */

// Map Jira statusCategory.key to normalized status
const STATUS_FROM_JIRA_CATEGORY: Record<string, NormalizedTaskStatus> = {
  new: 'TODO',
  indeterminate: 'IN_PROGRESS',
  done: 'DONE',
  undefined: 'BACKLOG',
};

// Fallback: map common Jira status names to normalized status
const STATUS_FROM_JIRA_NAME: Record<string, NormalizedTaskStatus> = {
  backlog: 'BACKLOG',
  'selected for development': 'TODO',
  'to do': 'TODO',
  open: 'TODO',
  reopened: 'TODO',
  'in progress': 'IN_PROGRESS',
  'in development': 'IN_PROGRESS',
  'in review': 'IN_REVIEW',
  'code review': 'IN_REVIEW',
  'awaiting review': 'IN_REVIEW',
  done: 'DONE',
  closed: 'DONE',
  resolved: 'DONE',
  released: 'DONE',
  cancelled: 'CANCELLED',
  'won\'t do': 'CANCELLED',
  rejected: 'CANCELLED',
};

// Normalized status to common Jira transition target names
const STATUS_TO_JIRA: Record<NormalizedTaskStatus, string> = {
  BACKLOG: 'Backlog',
  TODO: 'To Do',
  IN_PROGRESS: 'In Progress',
  IN_REVIEW: 'In Review',
  DONE: 'Done',
  CANCELLED: 'Done', // Jira doesn't have a universal "cancelled" — closest is Done
};

// Jira priorities by name (case-insensitive)
const PRIORITY_FROM_JIRA_NAME: Record<string, NormalizedTaskPriority> = {
  highest: 'URGENT',
  high: 'HIGH',
  medium: 'MEDIUM',
  low: 'LOW',
  lowest: 'NONE',
};

// Jira priorities by ID (standard defaults: 1=Highest, 5=Lowest)
const PRIORITY_FROM_JIRA_ID: Record<number, NormalizedTaskPriority> = {
  1: 'URGENT',
  2: 'HIGH',
  3: 'MEDIUM',
  4: 'LOW',
  5: 'NONE',
};

const PRIORITY_TO_JIRA: Record<NormalizedTaskPriority, string> = {
  URGENT: 'Highest',
  HIGH: 'High',
  MEDIUM: 'Medium',
  LOW: 'Low',
  NONE: 'Lowest',
};

/**
 * Map a Jira status to normalized status.
 * Prefers statusCategory.key when available, falls back to status name.
 */
export function mapStatusFromJira(
  statusName: string,
  statusCategoryKey?: string,
): NormalizedTaskStatus {
  if (statusCategoryKey) {
    const fromCategory = STATUS_FROM_JIRA_CATEGORY[statusCategoryKey.toLowerCase()];
    if (fromCategory) return fromCategory;
  }

  const normalized = statusName.toLowerCase().trim();
  return STATUS_FROM_JIRA_NAME[normalized] ?? 'TODO';
}

export function mapStatusToJira(status: NormalizedTaskStatus): string {
  return STATUS_TO_JIRA[status] ?? 'To Do';
}

/**
 * Map Jira priority to normalized priority.
 * Accepts either name (string) or ID (number).
 */
export function mapPriorityFromJira(priority: number | string): NormalizedTaskPriority {
  if (typeof priority === 'number') {
    return PRIORITY_FROM_JIRA_ID[priority] ?? 'NONE';
  }

  const normalized = priority.toLowerCase().trim();
  return PRIORITY_FROM_JIRA_NAME[normalized] ?? 'NONE';
}

export function mapPriorityToJira(priority: NormalizedTaskPriority): string {
  return PRIORITY_TO_JIRA[priority] ?? 'Medium';
}
