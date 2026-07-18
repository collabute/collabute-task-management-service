import { eq, and } from 'drizzle-orm';
import { inngest } from '../inngest.client';
import { INNGEST_EVENTS } from '../inngest.types';
import type { ExternalTasksService } from '../../external-tasks/external-tasks.service';
import type { DrizzleService } from '../../database';
import { taskProviderConnections } from '../../database/schema';
import type { TaskProviderType } from '../../providers/types';

/**
 * Debounced sync function triggered by webhooks.
 * Batches rapid webhook events into a single sync per org (30s window).
 */
export function createExternalTaskSyncDebouncedFunction(
  externalTasksService: ExternalTasksService,
  drizzle: DrizzleService,
) {
  return inngest.createFunction(
    {
      id: 'external-task-sync-debounced',
      retries: 2,
      debounce: {
        period: '30s',
        key: 'event.data.organizationId',
      },
      // Shares one env-scoped pool with external-task-sync so a debounced
      // run can never execute concurrently with a requested sync for the
      // same org (they'd race on external_tasks inserts).
      concurrency: {
        scope: 'env',
        limit: 1,
        key: '"external-task-sync:" + event.data.organizationId',
      },
    },
    { event: INNGEST_EVENTS.EXTERNAL_TASK_SYNC_DEBOUNCED },
    async ({ event, logger }) => {
      const { organizationId, providerType, projectId, fullSync } = event.data;

      logger.info('Starting debounced external task sync', {
        organizationId,
        providerType,
      });

      await drizzle.db
        .update(taskProviderConnections)
        .set({ syncInProgress: true, syncStartedAt: new Date() })
        .where(
          and(
            eq(taskProviderConnections.organizationId, organizationId),
            eq(taskProviderConnections.providerType, providerType as TaskProviderType),
          ),
        );

      try {
        const result = await externalTasksService.syncFromProvider(
          organizationId,
          providerType as TaskProviderType,
          { projectId, fullSync },
        );

        logger.info('Debounced external task sync completed', {
          organizationId,
          created: result.created,
          updated: result.updated,
        });

        return {
          success: result.errors.length === 0,
          created: result.created,
          updated: result.updated,
          deleted: result.deleted,
          errorCount: result.errors.length,
        };
      } finally {
        await drizzle.db
          .update(taskProviderConnections)
          .set({ syncInProgress: false })
          .where(
            and(
              eq(taskProviderConnections.organizationId, organizationId),
              eq(taskProviderConnections.providerType, providerType as TaskProviderType),
            ),
          );
      }
    },
  );
}
