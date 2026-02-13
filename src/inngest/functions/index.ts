import type { ExternalTasksService } from '../../external-tasks/external-tasks.service';
import type { DrizzleService } from '../../database';
import { createExternalTaskSyncFunction } from './external-task-sync.function';
import { createExternalTaskSyncDebouncedFunction } from './external-task-sync-debounced.function';

export interface InngestFunctionDeps {
  externalTasksService: ExternalTasksService;
  drizzle: DrizzleService;
}

/** Builds all Inngest function handlers with their NestJS dependencies */
export function createInngestFunctions(deps: InngestFunctionDeps) {
  return [
    createExternalTaskSyncFunction(deps.externalTasksService, deps.drizzle),
    createExternalTaskSyncDebouncedFunction(
      deps.externalTasksService,
      deps.drizzle,
    ),
  ];
}
