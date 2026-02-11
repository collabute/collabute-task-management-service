import { inngest } from '../inngest.client';
import { INNGEST_EVENTS } from '../inngest.types';
import type { ExternalTasksService } from '../../external-tasks/external-tasks.service';
import type { TaskProviderType } from '../../providers/types';

/** Creates the Inngest function that handles async external task syncing */
export function createExternalTaskSyncFunction(
  externalTasksService: ExternalTasksService,
) {
  return inngest.createFunction(
    {
      id: 'external-task-sync',
      retries: 2,
    },
    { event: INNGEST_EVENTS.EXTERNAL_TASK_SYNC_REQUESTED },
    async ({ event, logger }) => {
      const { organizationId, providerType, projectId, fullSync } = event.data;

      logger.info('Starting external task sync', {
        organizationId,
        providerType,
        projectId,
        fullSync,
      });

      const result = await externalTasksService.syncFromProvider(
        organizationId,
        providerType as TaskProviderType,
        { projectId, fullSync },
      );

      logger.info('External task sync completed', {
        organizationId,
        created: result.created,
        updated: result.updated,
        deleted: result.deleted,
        errors: result.errors.length,
      });

      return {
        success: result.errors.length === 0,
        created: result.created,
        updated: result.updated,
        deleted: result.deleted,
        errorCount: result.errors.length,
      };
    },
  );
}
