import {
  NormalizedTaskStatus,
  NormalizedTaskPriority,
} from '../types/normalized-task.types';

// Linear status names mapped to normalized statuses
const STATUS_FROM_LINEAR: Record<string, NormalizedTaskStatus> = {
  // Backlog states
  backlog: 'BACKLOG',
  triage: 'BACKLOG',

  // Todo states
  todo: 'TODO',
  ready: 'TODO',
  'ready to start': 'TODO',
  unstarted: 'TODO',

  // In Progress states
  'in progress': 'IN_PROGRESS',
  started: 'IN_PROGRESS',
  'in development': 'IN_PROGRESS',

  // Review states
  'in review': 'IN_REVIEW',
  review: 'IN_REVIEW',
  'code review': 'IN_REVIEW',
  'pending review': 'IN_REVIEW',

  // Done states
  done: 'DONE',
  completed: 'DONE',
  merged: 'DONE',
  released: 'DONE',

  // Cancelled states
  canceled: 'CANCELLED',
  cancelled: 'CANCELLED',
  duplicate: 'CANCELLED',
  'won\'t fix': 'CANCELLED',
};

// Priority mappings (Linear uses 0-4, where 0 = no priority)
const PRIORITY_FROM_LINEAR: Record<number, NormalizedTaskPriority> = {
  0: 'NONE',
  1: 'URGENT',
  2: 'HIGH',
  3: 'MEDIUM',
  4: 'LOW',
};

const PRIORITY_TO_LINEAR: Record<NormalizedTaskPriority, number> = {
  NONE: 0,
  URGENT: 1,
  HIGH: 2,
  MEDIUM: 3,
  LOW: 4,
};

export function mapStatusFromLinear(
  linearStatus: string,
): NormalizedTaskStatus {
  const normalized = linearStatus.toLowerCase().trim();
  return STATUS_FROM_LINEAR[normalized] ?? 'TODO';
}

export function mapStatusToLinear(status: NormalizedTaskStatus): string {
  // Return the most common Linear status name for each normalized status
  switch (status) {
    case 'BACKLOG':
      return 'Backlog';
    case 'TODO':
      return 'Todo';
    case 'IN_PROGRESS':
      return 'In Progress';
    case 'IN_REVIEW':
      return 'In Review';
    case 'DONE':
      return 'Done';
    case 'CANCELLED':
      return 'Canceled';
    default:
      return 'Todo';
  }
}

export function mapPriorityFromLinear(
  linearPriority: number,
): NormalizedTaskPriority {
  return PRIORITY_FROM_LINEAR[linearPriority] ?? 'NONE';
}

export function mapPriorityToLinear(priority: NormalizedTaskPriority): number {
  return PRIORITY_TO_LINEAR[priority] ?? 0;
}
