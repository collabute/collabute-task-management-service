import type { LinearSyncStatus } from '../database';

export interface LinearIssueSyncedEventData {
  taskId: string;
  linearIssueId: string;
  linearIssueKey: string;
  syncStatus: LinearSyncStatus;
}

export const INNGEST_EVENTS = {
  LINEAR_ISSUE_SYNCED: 'task-management/linear-issue.synced',
} as const;

export type InngestEventName = (typeof INNGEST_EVENTS)[keyof typeof INNGEST_EVENTS];
