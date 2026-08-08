import { Injectable, Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DrizzleService } from '../database';
import { organizationSettings } from '../database/schema/organization-settings';
import { taskProviderConnections } from '../database/schema/task-providers';
import type { TaskProviderType } from '../providers/types';

export type TaskDestination = 'COLLABUTE' | 'LINEAR' | 'JIRA';

@Injectable()
export class TaskDestinationService {
  private readonly logger = new Logger(TaskDestinationService.name);

  constructor(private readonly drizzle: DrizzleService) {}

  async getDefaultDestination(organizationId: string): Promise<TaskDestination> {
    const [settings] = await this.drizzle.db
      .select({ defaultTaskDestination: organizationSettings.defaultTaskDestination })
      .from(organizationSettings)
      .where(eq(organizationSettings.organizationId, organizationId))
      .limit(1);

    const destination = settings?.defaultTaskDestination ?? 'COLLABUTE';
    if (
      destination === 'COLLABUTE' ||
      destination === 'LINEAR' ||
      destination === 'JIRA'
    ) {
      return destination;
    }

    this.logger.warn(
      `Unknown defaultTaskDestination "${String(destination)}" for org ${organizationId}; falling back to COLLABUTE`,
    );
    return 'COLLABUTE';
  }

  async hasProviderConnection(
    organizationId: string,
    providerType: TaskProviderType,
  ): Promise<boolean> {
    const [connection] = await this.drizzle.db
      .select({ id: taskProviderConnections.id })
      .from(taskProviderConnections)
      .where(
        and(
          eq(taskProviderConnections.organizationId, organizationId),
          eq(taskProviderConnections.providerType, providerType),
        ),
      )
      .limit(1);

    return Boolean(connection);
  }

  async resolveExecutionProvider(
    organizationId: string,
    suggestionProviderType?: TaskProviderType | null,
  ): Promise<TaskProviderType> {
    const preferred: TaskDestination = suggestionProviderType
      ? (suggestionProviderType as TaskDestination)
      : await this.getDefaultDestination(organizationId);

    if (preferred === 'COLLABUTE') {
      return 'COLLABUTE';
    }

    const hasConnection = await this.hasProviderConnection(organizationId, preferred);
    if (hasConnection) {
      return preferred;
    }

    this.logger.debug(
      `Org ${organizationId} prefers ${preferred} but has no connection; using COLLABUTE`,
    );
    return 'COLLABUTE';
  }
}
