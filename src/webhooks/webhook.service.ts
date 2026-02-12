import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { createHmac } from 'crypto';
import { eq, and } from 'drizzle-orm';
import { DrizzleService } from '../database';
import {
  taskProviderConnections,
  externalTasks,
  externalTaskComments,
  providerUserMappings,
} from '../database/schema';
import { ExternalTasksService } from '../external-tasks';
import { InngestService } from '../inngest';
import {
  mapStatusFromLinear,
  mapPriorityFromLinear,
} from '../providers/linear/linear-status-mapper';

interface LinearWebhookPayload {
  action: string;
  type: string;
  data: Record<string, unknown>;
  createdAt: string;
  organizationId?: string;
  webhookId?: string;
  // For OAuth events
  userId?: string;
  appUserId?: string;
}

type ConnectionRecord = typeof taskProviderConnections.$inferSelect;

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly externalTasksService: ExternalTasksService,
    private readonly inngestService: InngestService,
  ) {}

  /**
   * Process Linear webhook - handles all event types
   */
  async processLinearWebhook(
    rawBody: string,
    signature: string,
    payload: LinearWebhookPayload,
  ): Promise<{ processed: boolean; eventType: string }> {
    this.logger.log(
      `Received Linear webhook: ${payload.type}/${payload.action}`,
    );

    // Find connection by webhook ID or organization ID
    const connection = await this.findLinearConnection(payload);
    if (!connection) {
      this.logger.warn('No matching Linear connection found for webhook');
      return {
        processed: false,
        eventType: `${payload.type}/${payload.action}`,
      };
    }

    // Verify signature if webhook secret is configured
    if (connection.webhookSecret) {
      const isValid = this.verifyLinearSignature(
        rawBody,
        signature,
        connection.webhookSecret,
      );
      if (!isValid) {
        throw new BadRequestException('Invalid webhook signature');
      }
    }

    // Route to appropriate handler based on event type
    switch (payload.type) {
      case 'Issue':
        await this.handleIssueEvent(connection, payload);
        break;

      case 'Comment':
        await this.handleCommentEvent(connection, payload);
        break;

      case 'Project':
        await this.handleProjectEvent(connection, payload);
        break;

      case 'User':
        await this.handleUserEvent(connection, payload);
        break;

      case 'Notification':
        await this.handleNotificationEvent(connection, payload);
        break;

      case 'AppAuthorization':
        await this.handleOAuthEvent(connection, payload);
        break;

      default:
        this.logger.debug(`Unhandled Linear event type: ${payload.type}`);
    }

    return { processed: true, eventType: `${payload.type}/${payload.action}` };
  }

  // ============ Issue Events ============

  private async handleIssueEvent(
    connection: ConnectionRecord,
    payload: LinearWebhookPayload,
  ): Promise<void> {
    const issueData = payload.data;
    const externalId = issueData.id as string;

    switch (payload.action) {
      case 'create':
        await this.handleIssueCreated(connection, issueData);
        break;
      case 'update':
        await this.handleIssueUpdated(connection, externalId, issueData);
        break;
      case 'remove':
        await this.handleIssueDeleted(connection, externalId);
        break;
      default:
        this.logger.debug(`Ignoring Issue action: ${payload.action}`);
    }

    // Trigger debounced full sync to backfill assignee name/avatar data
    if (payload.action === 'create' || payload.action === 'update') {
      await this.inngestService.emitExternalTaskSyncDebounced({
        organizationId: connection.organizationId,
        providerType: 'LINEAR',
        fullSync: false,
      });
    }
  }

  private async handleIssueCreated(
    connection: ConnectionRecord,
    issueData: Record<string, unknown>,
  ): Promise<void> {
    const existing = await this.externalTasksService.getTaskByExternalId(
      connection.id,
      issueData.id as string,
    );

    if (existing) {
      this.logger.debug(
        `Issue ${issueData.identifier} already cached, updating`,
      );
      await this.updateCachedTask(existing.id, issueData);
      return;
    }

    await this.drizzle.db.insert(externalTasks).values({
      providerType: 'LINEAR',
      connectionId: connection.id,
      externalId: issueData.id as string,
      externalKey: issueData.identifier as string,
      externalUrl: issueData.url as string,
      title: issueData.title as string,
      description: (issueData.description as string) ?? null,
      status: this.mapLinearStatus(issueData),
      priority: mapPriorityFromLinear((issueData.priority as number) ?? 0),
      assigneeExternalId: (issueData.assigneeId as string) ?? null,
      dueDate: issueData.dueDate ? new Date(issueData.dueDate as string) : null,
      externalCreatedAt: new Date(issueData.createdAt as string),
      externalUpdatedAt: new Date(issueData.updatedAt as string),
      lastSyncedAt: new Date(),
      organizationId: connection.organizationId,
      providerMetadata: { stateId: issueData.stateId },
    });

    this.logger.log(`Cached new Linear issue: ${issueData.identifier}`);
  }

  private async handleIssueUpdated(
    connection: ConnectionRecord,
    externalId: string,
    issueData: Record<string, unknown>,
  ): Promise<void> {
    const existing = await this.externalTasksService.getTaskByExternalId(
      connection.id,
      externalId,
    );

    if (!existing) {
      await this.handleIssueCreated(connection, issueData);
      return;
    }

    await this.updateCachedTask(existing.id, issueData);
    this.logger.log(`Updated cached Linear issue: ${issueData.identifier}`);
  }

  private async handleIssueDeleted(
    connection: ConnectionRecord,
    externalId: string,
  ): Promise<void> {
    const existing = await this.externalTasksService.getTaskByExternalId(
      connection.id,
      externalId,
    );

    if (!existing) return;

    await this.drizzle.db
      .update(externalTasks)
      .set({
        status: 'CANCELLED',
        lastSyncedAt: new Date(),
        syncVersion: existing.syncVersion + 1,
      })
      .where(eq(externalTasks.id, existing.id));

    this.logger.log(`Marked Linear issue as deleted: ${existing.externalKey}`);
  }

  // ============ Comment Events ============
  // Use case: Store comments for AI context when generating suggestions

  private async handleCommentEvent(
    connection: ConnectionRecord,
    payload: LinearWebhookPayload,
  ): Promise<void> {
    const commentData = payload.data;

    switch (payload.action) {
      case 'create':
        await this.handleCommentCreated(connection, commentData);
        break;
      case 'update':
        await this.handleCommentUpdated(commentData);
        break;
      case 'remove':
        await this.handleCommentDeleted(commentData);
        break;
    }
  }

  private async handleCommentCreated(
    connection: ConnectionRecord,
    commentData: Record<string, unknown>,
  ): Promise<void> {
    const issueId = commentData.issueId as string;
    if (!issueId) return;

    // Find the cached task
    const task = await this.externalTasksService.getTaskByExternalId(
      connection.id,
      issueId,
    );

    if (!task) {
      this.logger.debug(`Comment for uncached issue ${issueId}, skipping`);
      return;
    }

    const user = commentData.user as { id?: string; name?: string } | undefined;

    await this.drizzle.db.insert(externalTaskComments).values({
      externalId: commentData.id as string,
      externalTaskId: task.id,
      externalUserId: user?.id ?? null,
      externalUserName: user?.name ?? null,
      body: commentData.body as string,
      bodyHtml: (commentData.bodyData as string) ?? null,
      externalCreatedAt: commentData.createdAt
        ? new Date(commentData.createdAt as string)
        : null,
      externalUpdatedAt: commentData.updatedAt
        ? new Date(commentData.updatedAt as string)
        : null,
    });

    this.logger.log(`Cached comment on ${task.externalKey}`);
  }

  private async handleCommentUpdated(
    commentData: Record<string, unknown>,
  ): Promise<void> {
    const externalId = commentData.id as string;

    await this.drizzle.db
      .update(externalTaskComments)
      .set({
        body: commentData.body as string,
        bodyHtml: (commentData.bodyData as string) ?? null,
        externalUpdatedAt: commentData.updatedAt
          ? new Date(commentData.updatedAt as string)
          : null,
        lastSyncedAt: new Date(),
      })
      .where(eq(externalTaskComments.externalId, externalId));

    this.logger.debug(`Updated comment ${externalId}`);
  }

  private async handleCommentDeleted(
    commentData: Record<string, unknown>,
  ): Promise<void> {
    const externalId = commentData.id as string;

    await this.drizzle.db
      .delete(externalTaskComments)
      .where(eq(externalTaskComments.externalId, externalId));

    this.logger.debug(`Deleted comment ${externalId}`);
  }

  // ============ Project Events ============
  // Use case: Keep project/team info updated for task creation targeting

  private async handleProjectEvent(
    connection: ConnectionRecord,
    payload: LinearWebhookPayload,
  ): Promise<void> {
    const projectData = payload.data;

    switch (payload.action) {
      case 'update':
        // If this project is the default, update connection metadata
        if (connection.defaultProjectId === projectData.id) {
          await this.drizzle.db
            .update(taskProviderConnections)
            .set({
              defaultProjectName: projectData.name as string,
            })
            .where(eq(taskProviderConnections.id, connection.id));

          this.logger.log(
            `Updated default project name to ${projectData.name}`,
          );
        }
        break;

      case 'remove':
        // If default project was deleted, clear it
        if (connection.defaultProjectId === projectData.id) {
          await this.drizzle.db
            .update(taskProviderConnections)
            .set({
              defaultProjectId: null,
              defaultProjectName: null,
            })
            .where(eq(taskProviderConnections.id, connection.id));

          this.logger.warn(`Default project ${projectData.id} was deleted`);
        }
        break;
    }
  }

  // ============ User Events ============
  // Use case: Keep user mappings accurate for assignee suggestions

  private async handleUserEvent(
    connection: ConnectionRecord,
    payload: LinearWebhookPayload,
  ): Promise<void> {
    const userData = payload.data;

    switch (payload.action) {
      case 'update':
        // Update user display name/email in mappings
        await this.drizzle.db
          .update(providerUserMappings)
          .set({
            providerDisplayName: userData.name as string,
            providerEmail: (userData.email as string) ?? null,
          })
          .where(
            and(
              eq(providerUserMappings.connectionId, connection.id),
              eq(providerUserMappings.providerUserId, userData.id as string),
            ),
          );

        this.logger.debug(`Updated user mapping for ${userData.name}`);
        break;

      case 'remove':
        // User left the workspace, remove mapping
        await this.drizzle.db
          .delete(providerUserMappings)
          .where(
            and(
              eq(providerUserMappings.connectionId, connection.id),
              eq(providerUserMappings.providerUserId, userData.id as string),
            ),
          );

        this.logger.log(`Removed user mapping for deleted user ${userData.id}`);
        break;
    }
  }

  // ============ Inbox Notification Events ============
  // Use case: Surface Linear notifications in Collabute app

  private async handleNotificationEvent(
    connection: ConnectionRecord,
    payload: LinearWebhookPayload,
  ): Promise<void> {
    if (payload.action !== 'create') return;

    const notificationData = payload.data;

    // Emit to communication service via Inngest for user notification
    await this.inngestService.emitExternalWebhookReceived({
      providerType: 'LINEAR',
      connectionId: connection.id,
      organizationId: connection.organizationId,
      eventType: 'notification.created',
      externalId: notificationData.id as string,
      payload: {
        type: notificationData.type,
        issueId: notificationData.issueId,
        commentId: notificationData.commentId,
        actorId: notificationData.actorId,
        createdAt: notificationData.createdAt,
        readAt: notificationData.readAt,
      },
    });

    this.logger.log(`Emitted Linear notification event for processing`);
  }

  // ============ OAuth Authorization Events ============
  // Use case: Handle access revocation - cleanup connection

  private async handleOAuthEvent(
    connection: ConnectionRecord,
    payload: LinearWebhookPayload,
  ): Promise<void> {
    if (payload.action === 'revoked') {
      this.logger.warn(
        `OAuth access revoked for connection ${connection.id}, disabling sync`,
      );

      // Disable the connection (don't delete - preserve history)
      await this.drizzle.db
        .update(taskProviderConnections)
        .set({
          syncEnabled: false,
          accessToken: '', // Clear token
          refreshToken: null,
        })
        .where(eq(taskProviderConnections.id, connection.id));

      // Emit event for potential notification to admin
      await this.inngestService.emitExternalWebhookReceived({
        providerType: 'LINEAR',
        connectionId: connection.id,
        organizationId: connection.organizationId,
        eventType: 'oauth.revoked',
        externalId: connection.id,
        payload: {
          revokedAt: new Date().toISOString(),
          userId: payload.userId,
        },
      });
    }
  }

  // ============ Helpers ============

  private async findLinearConnection(payload: LinearWebhookPayload) {
    if (payload.webhookId) {
      const [conn] = await this.drizzle.db
        .select()
        .from(taskProviderConnections)
        .where(eq(taskProviderConnections.webhookId, payload.webhookId))
        .limit(1);
      if (conn) return conn;
    }

    const orgId = payload.organizationId;
    if (orgId) {
      const [conn] = await this.drizzle.db
        .select()
        .from(taskProviderConnections)
        .where(eq(taskProviderConnections.providerWorkspaceId, orgId))
        .limit(1);
      if (conn) return conn;
    }

    return null;
  }

  private verifyLinearSignature(
    rawBody: string,
    signature: string,
    secret: string,
  ): boolean {
    const hmac = createHmac('sha256', secret);
    hmac.update(rawBody);
    const expected = hmac.digest('hex');
    return signature === expected;
  }

  private async updateCachedTask(
    taskId: string,
    issueData: Record<string, unknown>,
  ): Promise<void> {
    await this.drizzle.db
      .update(externalTasks)
      .set({
        title: issueData.title as string,
        description: (issueData.description as string) ?? null,
        status: this.mapLinearStatus(issueData),
        priority: mapPriorityFromLinear((issueData.priority as number) ?? 0),
        assigneeExternalId: (issueData.assigneeId as string) ?? null,
        dueDate: issueData.dueDate
          ? new Date(issueData.dueDate as string)
          : null,
        externalUpdatedAt: new Date(issueData.updatedAt as string),
        lastSyncedAt: new Date(),
      })
      .where(eq(externalTasks.id, taskId));
  }

  private mapLinearStatus(issueData: Record<string, unknown>) {
    const state = issueData.state as { name?: string } | undefined;
    return mapStatusFromLinear(state?.name ?? 'Todo');
  }
}
