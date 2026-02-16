import { Inngest, EventSchemas } from 'inngest';
import type {
  LinearIssueSyncedEventData,
  ExternalWebhookReceivedEventData,
  ExternalTaskSyncRequestedEventData,
  SuggestionGenerationRequestedEventData,
  MeetingProcessingCompletedEventData,
  UserNotificationRequestedEventData,
  SuggestionsCreatedEventData,
  TaskApprovedEventData,
} from './inngest.types';

type TaskManagementEvents = {
  'task-management/linear-issue.synced': { data: LinearIssueSyncedEventData };
  'task-management/external-webhook.received': {
    data: ExternalWebhookReceivedEventData;
  };
  'task-management/external-task-sync.requested': {
    data: ExternalTaskSyncRequestedEventData;
  };
  'task-management/external-task-sync.debounced': {
    data: ExternalTaskSyncRequestedEventData;
  };
  'task-management/suggestion-generation.requested': {
    data: SuggestionGenerationRequestedEventData;
  };
  // Cross-service event (listened to, emitted by meeting-service)
  'meeting/processing.completed': { data: MeetingProcessingCompletedEventData };
  // User notification events
  'notification/user-notification.requested': {
    data: UserNotificationRequestedEventData;
  };
  'task-management/suggestions.created': { data: SuggestionsCreatedEventData };
  'task-management/task.approved': { data: TaskApprovedEventData };
};

export const inngest = new Inngest({
  id: 'collabute-task-management-service',
  schemas: new EventSchemas().fromRecord<TaskManagementEvents>(),
});

export type InngestClient = typeof inngest;
