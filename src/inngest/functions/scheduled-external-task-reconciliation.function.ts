import { eq } from 'drizzle-orm';
import { inngest } from '../inngest.client';
import type { DrizzleService } from '../../database';
import { taskProviderConnections } from '../../database/schema';
import type { TaskProviderType } from '../../providers/types';
import type { InngestService } from '../inngest.service';

import { isStaleForFullSync } from '../../external-tasks/external-task-reconciliation.util';

/**
 * Every 6 hours: queue sync for all enabled connections.
 * Uses incremental sync by default; upgrades to full sync when never synced
 * or last success is older than 7 days (combines plan's daily full-sync sweep).
 */
export function createScheduledExternalTaskReconciliationFunction(
  drizzle: DrizzleService,
  inngestService: InngestService,
) {
  return inngest.createFunction(
    {
      id: 'scheduled-external-task-reconciliation',
      retries: 1,
    },
    { cron: '0 */6 * * *' },
    async ({ logger }) => {
      const connections = await drizzle.db
        .select({
          organizationId: taskProviderConnections.organizationId,
          providerType: taskProviderConnections.providerType,
          lastSyncSucceededAt: taskProviderConnections.lastSyncSucceededAt,
        })
        .from(taskProviderConnections)
        .where(eq(taskProviderConnections.syncEnabled, true));

      let incrementalQueued = 0;
      let fullQueued = 0;

      for (const connection of connections) {
        const fullSync = isStaleForFullSync(connection.lastSyncSucceededAt);
        await inngestService.emitExternalTaskSyncRequested({
          organizationId: connection.organizationId,
          providerType: connection.providerType as TaskProviderType,
          fullSync,
        });

        if (fullSync) {
          fullQueued++;
        } else {
          incrementalQueued++;
        }
      }

      logger.info('Scheduled external task reconciliation queued', {
        connections: connections.length,
        incrementalQueued,
        fullQueued,
      });

      return { connections: connections.length, incrementalQueued, fullQueued };
    },
  );
}
