import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import {
  DrizzleService,
  externalTaskComments,
  externalTasks,
  linearWorkspaces,
  meetings,
  taskLinearIssues,
  tasks,
} from '../database';
import { LinearApiService } from './linear-api.service';
import { LinearUserMatcherService } from './linear-user-matcher.service';
import type { LinearIssueSyncResult } from './linear.types';
import { TASK_TO_LINEAR_PRIORITY } from './linear.types';

const MAX_SYNC_ATTEMPTS = 3;

@Injectable()
export class LinearSyncService {
  private readonly logger = new Logger(LinearSyncService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly linearApi: LinearApiService,
    private readonly userMatcher: LinearUserMatcherService,
  ) {}

  async syncTaskToLinear(
    organizationId: string,
    taskId: string,
    teamId?: string,
  ): Promise<LinearIssueSyncResult> {
    const [workspace] = await this.drizzle.db
      .select()
      .from(linearWorkspaces)
      .where(eq(linearWorkspaces.organizationId, organizationId))
      .limit(1);
    if (!workspace) throw new BadRequestException('No Linear workspace connected');

    const resolvedTeamId = teamId ?? workspace.defaultTeamId;
    if (!resolvedTeamId)
      throw new BadRequestException('No team ID provided and no default team set');

    const [task] = await this.drizzle.db
      .select({
        id: tasks.id,
        title: tasks.title,
        description: tasks.description,
        priority: tasks.priority,
        dueDate: tasks.dueDate,
        assigneeId: tasks.assigneeId,
        meetingId: tasks.meetingId,
        meetingTitle: meetings.title,
      })
      .from(tasks)
      .leftJoin(meetings, eq(tasks.meetingId, meetings.id))
      .where(and(eq(tasks.id, taskId), eq(meetings.organizationId, organizationId)))
      .limit(1);
    if (!task) throw new BadRequestException('Task not found');

    const [existingSync] = await this.drizzle.db
      .select()
      .from(taskLinearIssues)
      .where(eq(taskLinearIssues.taskId, taskId))
      .limit(1);
    if (existingSync?.syncStatus === 'SYNCED') {
      return {
        taskId,
        linearIssueId: existingSync.linearIssueId ?? '',
        linearIssueKey: existingSync.linearIssueKey ?? '',
        linearIssueUrl: existingSync.linearIssueUrl ?? '',
        syncStatus: 'SYNCED',
      };
    }

    if (existingSync && existingSync.syncAttempts >= MAX_SYNC_ATTEMPTS) {
      throw new BadRequestException(
        `Sync failed after ${MAX_SYNC_ATTEMPTS} attempts. Last error: ${existingSync.syncError ?? 'Unknown error'}`,
      );
    }

    return await this.drizzle.db.transaction(async (tx) => {
      let syncRecordId: string;
      if (existingSync) {
        await tx
          .update(taskLinearIssues)
          .set({
            syncStatus: 'PENDING',
            syncAttempts: existingSync.syncAttempts + 1,
            syncError: null,
          })
          .where(eq(taskLinearIssues.id, existingSync.id));
        syncRecordId = existingSync.id;
      } else {
        const [newRecord] = await tx
          .insert(taskLinearIssues)
          .values({
            taskId,
            workspaceId: workspace.id,
            syncStatus: 'PENDING',
            syncAttempts: 1,
          })
          .returning({ id: taskLinearIssues.id });
        syncRecordId = newRecord.id;
      }

      try {
        let linearAssigneeId: string | undefined;
        if (task.assigneeId) {
          linearAssigneeId =
            (await this.userMatcher.findLinearUserByPlatformUser(
              organizationId,
              task.assigneeId,
            )) ?? undefined;
        }

        let description = task.description ?? '';
        if (task.meetingTitle)
          description = `**From meeting:** ${task.meetingTitle}\n\n${description}`;

        const linearPriority = TASK_TO_LINEAR_PRIORITY[task.priority] ?? 3;
        const issue = await this.linearApi.createIssue(organizationId, {
          teamId: resolvedTeamId,
          title: task.title,
          description: description || undefined,
          assigneeId: linearAssigneeId,
          priority: linearPriority,
          dueDate: task.dueDate?.toISOString(),
        });

        await tx
          .update(taskLinearIssues)
          .set({
            linearIssueId: issue.id,
            linearIssueKey: issue.identifier,
            linearIssueUrl: issue.url,
            syncStatus: 'SYNCED',
            lastSyncedAt: new Date(),
            syncError: null,
          })
          .where(eq(taskLinearIssues.id, syncRecordId));

        this.logger.log(`Synced task ${taskId} to Linear issue ${issue.identifier}`);
        return {
          taskId,
          linearIssueId: issue.id,
          linearIssueKey: issue.identifier,
          linearIssueUrl: issue.url,
          syncStatus: 'SYNCED' as const,
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        await tx
          .update(taskLinearIssues)
          .set({ syncStatus: 'FAILED', syncError: errorMessage })
          .where(eq(taskLinearIssues.id, syncRecordId));
        this.logger.error(`Failed to sync task ${taskId} to Linear`, error);
        return {
          taskId,
          linearIssueId: '',
          linearIssueKey: '',
          linearIssueUrl: '',
          syncStatus: 'FAILED' as const,
        };
      }
    });
  }

  async getSyncStatus(taskId: string): Promise<LinearIssueSyncResult | null> {
    const [syncRecord] = await this.drizzle.db
      .select()
      .from(taskLinearIssues)
      .where(eq(taskLinearIssues.taskId, taskId))
      .limit(1);
    if (!syncRecord) return null;
    return {
      taskId,
      linearIssueId: syncRecord.linearIssueId ?? '',
      linearIssueKey: syncRecord.linearIssueKey ?? '',
      linearIssueUrl: syncRecord.linearIssueUrl ?? '',
      syncStatus: syncRecord.syncStatus,
    };
  }

  async retrySyncTask(organizationId: string, taskId: string): Promise<LinearIssueSyncResult> {
    const [syncRecord] = await this.drizzle.db
      .select()
      .from(taskLinearIssues)
      .innerJoin(tasks, eq(taskLinearIssues.taskId, tasks.id))
      .innerJoin(meetings, eq(tasks.meetingId, meetings.id))
      .where(and(eq(taskLinearIssues.taskId, taskId), eq(meetings.organizationId, organizationId)))
      .limit(1);
    if (!syncRecord) throw new BadRequestException('No sync record found for this task');
    const sync = syncRecord.task_linear_issues;
    if (sync.syncStatus === 'SYNCED') {
      return {
        taskId,
        linearIssueId: sync.linearIssueId ?? '',
        linearIssueKey: sync.linearIssueKey ?? '',
        linearIssueUrl: sync.linearIssueUrl ?? '',
        syncStatus: 'SYNCED',
      };
    }
    const [workspace] = await this.drizzle.db
      .select()
      .from(linearWorkspaces)
      .where(and(eq(linearWorkspaces.id, sync.workspaceId), eq(linearWorkspaces.organizationId, organizationId)))
      .limit(1);
    return this.syncTaskToLinear(organizationId, taskId, workspace?.defaultTeamId ?? undefined);
  }

  /**
   * Remove all Linear-related cached data for an organization.
   * Called when Linear workspace is disconnected from the gateway.
   */
  async cleanupOrganizationData(organizationId: string): Promise<void> {
    // Find Linear tasks for this org to cascade-delete comments
    const orgTasks = await this.drizzle.db
      .select({ id: externalTasks.id })
      .from(externalTasks)
      .where(
        and(
          eq(externalTasks.organizationId, organizationId),
          eq(externalTasks.providerType, 'LINEAR'),
        ),
      );

    const taskIds = orgTasks.map((t) => t.id);

    if (taskIds.length > 0) {
      await this.drizzle.db
        .delete(externalTaskComments)
        .where(inArray(externalTaskComments.externalTaskId, taskIds));
    }

    // Delete Linear external tasks only
    await this.drizzle.db
      .delete(externalTasks)
      .where(
        and(
          eq(externalTasks.organizationId, organizationId),
          eq(externalTasks.providerType, 'LINEAR'),
        ),
      );

    // Clear in-memory Linear API client cache so reconnect uses the new token
    this.linearApi.clearCache(organizationId);

    this.logger.log(
      `Cleaned up Linear data for org ${organizationId}: ${taskIds.length} tasks removed`,
    );
  }
}
