import type { LinearSyncStatus, TaskProviderType } from '../database';

export interface LinearIssueSyncedEventData {
  taskId: string;
  linearIssueId: string;
  linearIssueKey: string;
  syncStatus: LinearSyncStatus;
}

export interface ExternalWebhookReceivedEventData {
  providerType: TaskProviderType;
  connectionId: string;
  organizationId: string;
  eventType: string;
  externalId: string;
  payload: Record<string, unknown>;
}

export interface ExternalTaskSyncRequestedEventData {
  organizationId: string;
  providerType: TaskProviderType;
  projectId?: string;
  fullSync?: boolean;
}

export interface SuggestionGenerationRequestedEventData {
  meetingId: string;
  organizationId: string;
  userId: string;
  transcriptSummary: string;
  actionItems?: string[];
  connectionId?: string;
  providerType?: TaskProviderType;
  targetProjectId?: string;
}

export interface MeetingProcessingCompletedEventData {
  meetingId: string;
  organizationId: string;
  userId: string;
}

// User notification events - for desktop inbox
export type UserNotificationType =
  | 'SUGGESTION_CREATED'
  | 'TASK_APPROVED'
  | 'TASK_UPDATED'
  | 'TASK_CREATED'
  | 'MEETING_COMPLETED'
  | 'TRANSCRIPT_READY'
  | 'SYNC_COMPLETED';

export type NotificationSourceType =
  | 'MEETING'
  | 'SUGGESTION'
  | 'EXTERNAL_TASK'
  | 'SYSTEM';

export interface UserNotificationRequestedEventData {
  userId: string;
  organizationId: string;
  type: UserNotificationType;
  sourceType: NotificationSourceType;
  sourceId: string;
  title: string; // AI-generated
  description: string; // AI-generated
  actionUrl?: string;
  metadata?: Record<string, unknown>;
}

export interface SuggestionsCreatedEventData {
  meetingId: string;
  meetingTitle: string;
  organizationId: string;
  userId: string;
  suggestionIds: string[];
  suggestionCount: number;
  // AI-generated notification content
  notificationTitle: string;
  notificationDescription: string;
}

export interface TaskApprovedEventData {
  suggestionId: string;
  organizationId: string;
  userId: string;
  externalTaskId: string;
  externalTaskKey: string;
  taskTitle: string;
  providerType: TaskProviderType;
  // AI-generated notification content
  notificationTitle: string;
  notificationDescription: string;
}

export const INNGEST_EVENTS = {
  LINEAR_ISSUE_SYNCED: 'task-management/linear-issue.synced',
  EXTERNAL_WEBHOOK_RECEIVED: 'task-management/external-webhook.received',
  EXTERNAL_TASK_SYNC_REQUESTED: 'task-management/external-task-sync.requested',
  EXTERNAL_TASK_SYNC_DEBOUNCED: 'task-management/external-task-sync.debounced',
  SUGGESTION_GENERATION_REQUESTED:
    'task-management/suggestion-generation.requested',
  // Cross-service event (emitted by meeting-service)
  MEETING_PROCESSING_COMPLETED: 'meeting/processing.completed',
  // User notification events
  USER_NOTIFICATION_REQUESTED: 'notification/user-notification.requested',
  SUGGESTIONS_CREATED: 'task-management/suggestions.created',
  TASK_APPROVED: 'task-management/task.approved',
} as const;

export type InngestEventName =
  (typeof INNGEST_EVENTS)[keyof typeof INNGEST_EVENTS];
