import type { ExternalTasksService } from '../../external-tasks/external-tasks.service';
import type { DrizzleService } from '../../database';
import type { InngestService } from '../inngest.service';
import type { InboxClient } from '../../common/clients/inbox.client';
import { createExternalTaskSyncFunction } from './external-task-sync.function';
import { createExternalTaskSyncDebouncedFunction } from './external-task-sync-debounced.function';
import { createScheduledExternalTaskReconciliationFunction } from './scheduled-external-task-reconciliation.function';
import { createTaskDueDateReminderFunction } from './task-due-date-reminder.function';

export interface InngestFunctionDeps {
  externalTasksService: ExternalTasksService;
  drizzle: DrizzleService;
  inngestService: InngestService;
  inboxClient: InboxClient;
}

/** Builds all Inngest function handlers with their NestJS dependencies */
export function createInngestFunctions(deps: InngestFunctionDeps) {
  return [
    createExternalTaskSyncFunction(deps.externalTasksService, deps.drizzle),
    createExternalTaskSyncDebouncedFunction(deps.externalTasksService, deps.drizzle),
    createScheduledExternalTaskReconciliationFunction(deps.drizzle, deps.inngestService),
    createTaskDueDateReminderFunction(deps.externalTasksService, deps.inboxClient),
  ];
}
