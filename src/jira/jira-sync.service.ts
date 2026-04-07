import { Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import {
  DrizzleService,
  externalTaskComments,
  externalTasks,
} from '../database';
import { JiraApiService } from './jira-api.service';

@Injectable()
export class JiraSyncService {
  private readonly logger = new Logger(JiraSyncService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly jiraApi: JiraApiService,
  ) {}

  /**
   * Remove all Jira-related cached data for an organization.
   * Called when Jira site is disconnected from the gateway.
   */
  async cleanupOrganizationData(organizationId: string): Promise<void> {
    // Find Jira tasks for this org to cascade-delete comments
    const orgTasks = await this.drizzle.db
      .select({ id: externalTasks.id })
      .from(externalTasks)
      .where(
        and(
          eq(externalTasks.organizationId, organizationId),
          eq(externalTasks.providerType, 'JIRA'),
        ),
      );

    const taskIds = orgTasks.map((t) => t.id);

    if (taskIds.length > 0) {
      await this.drizzle.db
        .delete(externalTaskComments)
        .where(inArray(externalTaskComments.externalTaskId, taskIds));
    }

    // Delete Jira external tasks only
    await this.drizzle.db
      .delete(externalTasks)
      .where(
        and(
          eq(externalTasks.organizationId, organizationId),
          eq(externalTasks.providerType, 'JIRA'),
        ),
      );

    this.jiraApi.clearCache(organizationId);

    this.logger.log(
      `Cleaned up Jira data for org ${organizationId}: ${taskIds.length} tasks removed`,
    );
  }
}
