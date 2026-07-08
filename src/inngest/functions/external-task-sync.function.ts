import { eq, and } from 'drizzle-orm';
import { inngest } from '../inngest.client';
import { INNGEST_EVENTS } from '../inngest.types';
import type { ExternalTasksService } from '../../external-tasks/external-tasks.service';
import type { DrizzleService } from '../../database';
import { taskProviderConnections } from '../../database/schema';
import type { TaskProviderType } from '../../providers/types';

/** Mark sync in-progress for a connection */
async function setSyncInProgress(
  drizzle: DrizzleService,
  organizationId: string,
  providerType: string,
  inProgress: boolean,
): Promise<void> {
  await drizzle.db
    .update(taskProviderConnections)
    .set({
      syncInProgress: inProgress,
      ...(inProgress ? { syncStartedAt: new Date() } : {}),
    })
    .where(
      and(
        eq(taskProviderConnections.organizationId, organizationId),
        eq(taskProviderConnections.providerType, providerType as TaskProviderType),
      ),
    );
}

/** Creates the Inngest function that handles async external task syncing */
export function createExternalTaskSyncFunction(
  externalTasksService: ExternalTasksService,
  drizzle: DrizzleService,
) {
  return inngest.createFunction(
    {
      id: 'external-task-sync',
      retries: 2,
      // env scope (not the default per-function scope) so this pool is
      // SHARED with external-task-sync-debounced — otherwise the two
      // functions can run syncFromProvider concurrently for the same org
      // and race on external_tasks inserts.
      concurrency: {
        scope: 'env',
        limit: 1,
        key: '"external-task-sync:" + event.data.organizationId',
      },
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

      await setSyncInProgress(drizzle, organizationId, providerType, true);

      try {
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
      } finally {
        await setSyncInProgress(drizzle, organizationId, providerType, false);
      }
    },
  );
}
