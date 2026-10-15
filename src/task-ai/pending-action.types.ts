/**
 * Pending action types for human-in-the-loop tool confirmation.
 * Actions are stored in Redis with 5-min TTL and executed only after user confirms.
 */

import type { TaskProviderType } from '../providers/types/normalized-task.types';
export type { TaskProviderType };

export interface PendingCreateTask {
  action: 'create';
  userId: string;
  organizationId: string;
  providerType: TaskProviderType;
  createdAt: string;
  payload: {
    title: string;
    description?: string;
    priority?: 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
    assigneeEmail?: string;
    assigneeExternalId?: string;
    assigneeName?: string;
    dueDate?: string;
    projectId?: string;
  };
}

export interface PendingBulkCreateTasks {
  action: 'bulk_create';
  userId: string;
  organizationId: string;
  providerType: TaskProviderType;
  createdAt: string;
  payload: {
    tasks: Array<{
      title: string;
      description?: string;
      priority?: 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
      assigneeEmail?: string;
      assigneeExternalId?: string;
      assigneeName?: string;
      dueDate?: string;
      projectId?: string;
    }>;
  };
}

export interface PendingUpdateTask {
  action: 'update';
  userId: string;
  organizationId: string;
  providerType: TaskProviderType;
  createdAt: string;
  payload: {
    taskId: string;
    taskKey?: string;
    currentValues: Record<string, unknown>;
    proposedChanges: Record<string, unknown>;
  };
}

export interface PendingAssignTask {
  action: 'assign';
  userId: string;
  organizationId: string;
  providerType: TaskProviderType;
  createdAt: string;
  payload: {
    taskId: string;
    taskKey?: string;
    currentAssigneeId?: string;
    currentAssigneeName?: string;
    newAssigneeEmail: string;
    newAssigneeExternalId?: string;
    newAssigneeName?: string;
  };
}

export type PendingTaskAction =
  | PendingCreateTask
  | PendingBulkCreateTasks
  | PendingUpdateTask
  | PendingAssignTask;

export const PENDING_ACTION_TTL_SECONDS = 300; // 5 minutes
export const PENDING_ACTION_KEY_PREFIX = 'pending:task-action:';

/** Cloud coding agents that can implement a task. Order matches the gateway. */
export const CODING_AGENT_PROVIDERS = ['cursor', 'tembo', 'devin'] as const;
export type CodingAgentProvider = (typeof CODING_AGENT_PROVIDERS)[number];

export function parseCodingAgentProvider(value: unknown): CodingAgentProvider | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return (CODING_AGENT_PROVIDERS as readonly string[]).includes(normalized)
    ? (normalized as CodingAgentProvider)
    : undefined;
}
