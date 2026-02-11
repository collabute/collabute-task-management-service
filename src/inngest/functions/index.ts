import type { ExternalTasksService } from '../../external-tasks/external-tasks.service';
import { createExternalTaskSyncFunction } from './external-task-sync.function';

export interface InngestFunctionDeps {
  externalTasksService: ExternalTasksService;
}

/** Builds all Inngest function handlers with their NestJS dependencies */
export function createInngestFunctions(deps: InngestFunctionDeps) {
  return [createExternalTaskSyncFunction(deps.externalTasksService)];
}
