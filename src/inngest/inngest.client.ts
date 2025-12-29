import { Inngest, EventSchemas } from 'inngest';
import type { LinearIssueSyncedEventData } from './inngest.types';

type TaskManagementEvents = {
  'task-management/linear-issue.synced': { data: LinearIssueSyncedEventData };
};

export const inngest = new Inngest({
  id: 'collabute-task-management-service',
  schemas: new EventSchemas().fromRecord<TaskManagementEvents>(),
});

export type InngestClient = typeof inngest;
