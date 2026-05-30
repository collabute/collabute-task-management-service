import type { ExternalTasksService } from '../../external-tasks/external-tasks.service';
import type { DrizzleService } from '../../database';
import type { InngestService } from '../inngest.service';
import { createExternalTaskSyncFunction } from './external-task-sync.function';
import { createExternalTaskSyncDebouncedFunction } from './external-task-sync-debounced.function';
import { createScheduledExternalTaskReconciliationFunction } from './scheduled-external-task-reconciliation.function';

export interface InngestFunctionDeps {
  externalTasksService: ExternalTasksService;
  drizzle: DrizzleService;
  inngestService: InngestService;
}

/** Builds all Inngest function handlers with their NestJS dependencies */
export function createInngestFunctions(deps: InngestFunctionDeps) {
  return [
    createExternalTaskSyncFunction(deps.externalTasksService, deps.drizzle),
    createExternalTaskSyncDebouncedFunction(deps.externalTasksService, deps.drizzle),
    createScheduledExternalTaskReconciliationFunction(deps.drizzle, deps.inngestService),
  ];
}
