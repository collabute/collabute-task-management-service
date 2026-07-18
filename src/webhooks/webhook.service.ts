import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import { eq, and } from 'drizzle-orm';
import { DrizzleService } from '../database';
import {
  taskProviderConnections,
  externalTasks,
  externalTaskComments,
  providerUserMappings,
  jiraSites,
} from '../database/schema';
import { ExternalTasksService } from '../external-tasks';
import { InngestService } from '../inngest';
import { InboxClient } from '../common';
import { ContextPublisherService } from '../context-graph/context-publisher.service';
import { shouldPublishBlockerTransition } from '../external-tasks/blocker-signal.util';
import {
  mapStatusFromLinear,
  mapPriorityFromLinear,
} from '../providers/linear/linear-status-mapper';
import {
  mapStatusFromJira,
  mapPriorityFromJira,
} from '../providers/jira/jira-status-mapper';
import type { LinearWebhookPayload } from '../linear/linear.types';
import type { JiraWebhookPayload } from '../jira/jira.types';

type ConnectionRecord = typeof taskProviderConnections.$inferSelect;

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly externalTasksService: ExternalTasksService,
    private readonly inngestService: InngestService,
    private readonly configService: ConfigService,
    private readonly inboxClient: InboxClient,
    private readonly contextPublisher: ContextPublisherService,
  ) {}

  /**
   * Process Linear webhook - handles all event types
   */
  async processLinearWebhook(
    rawBody: string,
    signature: string,
    payload: LinearWebhookPayload,
  ): Promise<{ processed: boolean; eventType: string }> {
    this.logger.log(`Received Linear webhook: ${payload.type}/${payload.action}`);

    // Find connection by webhook ID or organization ID
    const connection = await this.findLinearConnection(payload);
    if (!connection) {
      this.logger.warn('No matching Linear connection found for webhook');
      return {
        processed: false,
        eventType: `${payload.type}/${payload.action}`,
      };
    }

    if (!connection.webhookSecret || !signature) {
      throw new BadRequestException('Missing Linear webhook signature configuration');
    }
    const isValid = this.verifyLinearSignature(rawBody, signature, connection.webhookSecret);
    if (!isValid) {
      throw new BadRequestException('Invalid webhook signature');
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
      this.logger.debug(`Issue ${issueData.identifier} already cached, updating`);
      await this.updateCachedTask(existing.id, issueData);
      return;
    }

    const projectFields = this.extractLinearProjectFields(issueData);

    // Upsert: a concurrently running sync can insert this issue between the
    // existence check above and this write — fold the race into an update.
    const [created] = await this.drizzle.db.insert(externalTasks).values({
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
      projectId: projectFields.projectId,
      projectName: projectFields.projectName,
      providerMetadata: { stateId: issueData.stateId },
    }).onConflictDoUpdate({
      target: [externalTasks.connectionId, externalTasks.externalId],
      set: {
        title: issueData.title as string,
        description: (issueData.description as string) ?? null,
        status: this.mapLinearStatus(issueData),
        priority: mapPriorityFromLinear((issueData.priority as number) ?? 0),
        assigneeExternalId: (issueData.assigneeId as string) ?? null,
        dueDate: issueData.dueDate ? new Date(issueData.dueDate as string) : null,
        externalUpdatedAt: new Date(issueData.updatedAt as string),
        lastSyncedAt: new Date(),
        projectId: projectFields.projectId,
        projectName: projectFields.projectName,
        providerMetadata: { stateId: issueData.stateId },
      },
    }).returning();

    if (!created) {
      this.logger.warn(`Insert returned no row for ${issueData.identifier}`);
      return;
    }

    this.logger.log(`Cached new Linear issue: ${issueData.identifier}`);
    void this.publishTaskBlockerSignal(connection.organizationId, created.id, null, {
      externalKey: created.externalKey,
      title: created.title,
      description: created.description,
      status: created.status,
      priority: created.priority,
    }).catch((err) =>
      this.logger.warn(
        `Failed to publish blocker signal for ${created.externalKey}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    void this.createTicketUpdateNotification(connection, {
      action: 'created',
      providerName: 'Linear',
      taskId: created.id,
      externalKey: issueData.identifier as string,
      title: issueData.title as string,
      actionUrl: issueData.url as string | undefined,
    });
  }

  private async handleIssueUpdated(
    connection: ConnectionRecord,
    externalId: string,
    issueData: Record<string, unknown>,
  ): Promise<void> {
    const existing = await this.externalTasksService.getTaskByExternalId(connection.id, externalId);

    if (!existing) {
      await this.handleIssueCreated(connection, issueData);
      return;
    }

    await this.updateCachedTask(existing.id, issueData);
    this.logger.log(`Updated cached Linear issue: ${issueData.identifier}`);
    void this.publishTaskBlockerSignal(connection.organizationId, existing.id, {
      externalKey: existing.externalKey,
      title: existing.title,
      description: existing.description,
      status: existing.status,
    }, {
      externalKey: (issueData.identifier as string) ?? existing.externalKey,
      title: (issueData.title as string) ?? existing.title,
      description: (issueData.description as string | null | undefined) ?? existing.description,
      status: this.mapLinearStatus(issueData),
      priority: mapPriorityFromLinear((issueData.priority as number) ?? 0),
    }).catch((err) =>
      this.logger.warn(
        `Failed to publish blocker signal for ${existing.externalKey}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    void this.createTicketUpdateNotification(connection, {
      action: 'updated',
      providerName: 'Linear',
      taskId: existing.id,
      externalKey: (issueData.identifier as string) ?? existing.externalKey,
      title: (issueData.title as string) ?? existing.title,
      actionUrl: (issueData.url as string | undefined) ?? existing.externalUrl ?? undefined,
    });
  }

  private async handleIssueDeleted(
    connection: ConnectionRecord,
    externalId: string,
  ): Promise<void> {
    const existing = await this.externalTasksService.getTaskByExternalId(connection.id, externalId);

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

  private async publishTaskBlockerSignal(
    organizationId: string,
    taskId: string,
    previous: {
      externalKey: string;
      title: string;
      description: string | null;
      status: string;
    } | null,
    task: {
      externalKey: string;
      title: string;
      description: string | null;
      status: string;
      priority: string;
    },
  ): Promise<void> {
    if (!shouldPublishBlockerTransition(previous, task)) return;

    const severity = task.priority === 'URGENT' ? 'urgent' : task.priority === 'HIGH' ? 'high' : 'medium';
    const evidenceSnippet = `${task.externalKey}: ${task.title}`.slice(0, 220);
    await this.contextPublisher.publishBlockerSignal({
      id: `task_blocker_${taskId}`,
      organizationId,
      title: `Blocked task: ${task.externalKey}`,
      description: evidenceSnippet,
      severity,
      sourceType: 'task',
      sourceId: taskId,
      evidenceSnippet,
    });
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
    const task = await this.externalTasksService.getTaskByExternalId(connection.id, issueId);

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
      externalCreatedAt: commentData.createdAt ? new Date(commentData.createdAt as string) : null,
      externalUpdatedAt: commentData.updatedAt ? new Date(commentData.updatedAt as string) : null,
    });

    this.logger.log(`Cached comment on ${task.externalKey}`);
    void this.createTaskCommentedNotification(connection, {
      providerName: 'Linear',
      taskId: task.id,
      externalKey: task.externalKey,
      title: task.title,
      actionUrl: task.externalUrl,
    });
  }

  private async handleCommentUpdated(commentData: Record<string, unknown>): Promise<void> {
    const externalId = commentData.id as string;

    await this.drizzle.db
      .update(externalTaskComments)
      .set({
        body: commentData.body as string,
        bodyHtml: (commentData.bodyData as string) ?? null,
        externalUpdatedAt: commentData.updatedAt ? new Date(commentData.updatedAt as string) : null,
        lastSyncedAt: new Date(),
      })
      .where(eq(externalTaskComments.externalId, externalId));

    this.logger.debug(`Updated comment ${externalId}`);
  }

  private async handleCommentDeleted(commentData: Record<string, unknown>): Promise<void> {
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

          this.logger.log(`Updated default project name to ${projectData.name}`);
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
      this.logger.warn(`OAuth access revoked for connection ${connection.id}, disabling sync`);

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

  // ============ Jira Webhook Processing ============

  async processJiraWebhook(
    rawBody: string,
    signature: string,
    authorization: string,
    payload: JiraWebhookPayload,
  ): Promise<{ processed: boolean; eventType: string }> {
    this.logger.log(`Received Jira webhook: ${payload.webhookEvent}`);

    const connection = await this.findJiraConnection(payload);
    if (!connection) {
      this.logger.warn('No matching Jira connection found for webhook');
      throw new BadRequestException('No matching Jira connection');
    }

    // Verify webhook authenticity:
    // 1. Admin webhooks use X-Hub-Signature (HMAC with configured secret)
    // 2. Dynamic webhooks (OAuth 2.0) use Authorization header with JWT signed by client secret
    if (connection.webhookSecret && signature) {
      const isValid = this.verifyJiraSignature(rawBody, signature, connection.webhookSecret);
      if (!isValid) {
        throw new BadRequestException('Invalid Jira webhook signature');
      }
    } else if (authorization) {
      this.verifyJiraBearerToken(authorization);
    } else {
      this.logger.warn('Jira webhook received with no authentication headers');
      throw new BadRequestException('Missing webhook authentication');
    }

    const event = payload.webhookEvent;

    if (event.startsWith('jira:issue_')) {
      await this.handleJiraIssueEvent(connection, payload);
    } else if (event.startsWith('comment_')) {
      await this.handleJiraCommentEvent(connection, payload);
    } else {
      this.logger.debug(`Unhandled Jira event: ${event}`);
    }

    return { processed: true, eventType: event };
  }

  private async handleJiraIssueEvent(
    connection: ConnectionRecord,
    payload: JiraWebhookPayload,
  ): Promise<void> {
    const issue = payload.issue;
    if (!issue) return;

    const event = payload.webhookEvent;

    if (event === 'jira:issue_created') {
      await this.handleJiraIssueCreated(connection, issue);
    } else if (event === 'jira:issue_updated') {
      await this.handleJiraIssueUpdated(connection, issue);
    } else if (event === 'jira:issue_deleted') {
      await this.handleJiraIssueDeleted(connection, issue.id);
    }

    // Trigger debounced sync for backfill
    if (event === 'jira:issue_created' || event === 'jira:issue_updated') {
      await this.inngestService.emitExternalTaskSyncDebounced({
        organizationId: connection.organizationId,
        providerType: 'JIRA',
        fullSync: false,
      });
    }
  }

  private async handleJiraIssueCreated(
    connection: ConnectionRecord,
    issue: { id: string; key: string; self: string; fields: Record<string, unknown> },
  ): Promise<void> {
    const existing = await this.externalTasksService.getTaskByExternalId(connection.id, issue.id);

    if (existing) {
      this.logger.debug(`Jira issue ${issue.key} already cached, updating`);
      await this.updateCachedJiraTask(existing.id, issue, existing.syncVersion);
      return;
    }

    const fields = issue.fields;
    const status = fields.status as { name: string; statusCategory?: { key: string } } | undefined;
    const priority = fields.priority as { name: string } | undefined;
    const assignee = fields.assignee as { accountId: string } | null | undefined;

    // Upsert: a concurrently running sync can insert this issue between the
    // existence check above and this write — fold the race into an update.
    const [created] = await this.drizzle.db
      .insert(externalTasks)
      .values({
        providerType: 'JIRA',
        connectionId: connection.id,
        externalId: issue.id,
        externalKey: issue.key,
        externalUrl: await this.buildJiraIssueUrl(connection.organizationId, issue.key),
        title: fields.summary as string,
        description: typeof fields.description === 'string' ? fields.description : null,
        status: mapStatusFromJira(status?.name ?? 'To Do', status?.statusCategory?.key),
        priority: priority ? mapPriorityFromJira(priority.name) : 'NONE',
        assigneeExternalId: assignee?.accountId ?? null,
        dueDate: fields.duedate ? new Date(fields.duedate as string) : null,
        externalCreatedAt: new Date(fields.created as string),
        externalUpdatedAt: new Date(fields.updated as string),
        lastSyncedAt: new Date(),
        organizationId: connection.organizationId,
        providerMetadata: {
          statusCategoryKey: status?.statusCategory?.key,
        },
      })
      .onConflictDoUpdate({
        target: [externalTasks.connectionId, externalTasks.externalId],
        set: {
          title: fields.summary as string,
          description: typeof fields.description === 'string' ? fields.description : null,
          status: mapStatusFromJira(status?.name ?? 'To Do', status?.statusCategory?.key),
          priority: priority ? mapPriorityFromJira(priority.name) : 'NONE',
          assigneeExternalId: assignee?.accountId ?? null,
          dueDate: fields.duedate ? new Date(fields.duedate as string) : null,
          externalUpdatedAt: new Date(fields.updated as string),
          lastSyncedAt: new Date(),
          providerMetadata: {
            statusCategoryKey: status?.statusCategory?.key,
          },
        },
      })
      .returning({ id: externalTasks.id });

    this.logger.log(`Cached new Jira issue: ${issue.key}`);
    void this.createTicketUpdateNotification(connection, {
      action: 'created',
      providerName: 'Jira',
      taskId: created.id,
      externalKey: issue.key,
      title: fields.summary as string,
      actionUrl: await this.buildJiraIssueUrl(connection.organizationId, issue.key),
    });
  }

  private async handleJiraIssueUpdated(
    connection: ConnectionRecord,
    issue: { id: string; key: string; self: string; fields: Record<string, unknown> },
  ): Promise<void> {
    const existing = await this.externalTasksService.getTaskByExternalId(connection.id, issue.id);

    if (!existing) {
      await this.handleJiraIssueCreated(connection, issue);
      return;
    }

    await this.updateCachedJiraTask(existing.id, issue, existing.syncVersion);
    this.logger.log(`Updated cached Jira issue: ${issue.key}`);
    void this.createTicketUpdateNotification(connection, {
      action: 'updated',
      providerName: 'Jira',
      taskId: existing.id,
      externalKey: issue.key,
      title: (issue.fields.summary as string) ?? existing.title,
      actionUrl: existing.externalUrl ?? (await this.buildJiraIssueUrl(connection.organizationId, issue.key)),
    });
  }

  /**
   * Shared inbox-notification path for external-task webhook events (ticket
   * create/update and new-comment). Each call site supplies its own
   * type/title/description/metadata; the guard, client call shape, and
   * catch-warn behavior are identical across all of them.
   */
  private async createTaskInboxNotification(
    connection: ConnectionRecord,
    input: {
      type: 'TASK_CREATED' | 'TASK_UPDATED' | 'TASK_COMMENTED';
      title: string;
      description: string;
      /** Internal externalTasks row id — sourceId for EXTERNAL_TASK is always the internal id. */
      taskId: string;
      actionUrl?: string;
      metadata: Record<string, unknown>;
    },
    warnMessage: string,
  ): Promise<void> {
    if (!connection.installerUserId || !this.inboxClient.isAvailable()) return;

    try {
      await this.inboxClient.createAndEmitNotification({
        userId: connection.installerUserId,
        organizationId: connection.organizationId,
        category: 'TICKET_UPDATE',
        type: input.type,
        title: input.title,
        description: input.description,
        sourceType: 'EXTERNAL_TASK',
        sourceId: input.taskId,
        actionUrl: input.actionUrl,
        metadata: input.metadata,
      });
    } catch (error) {
      this.logger.warn(warnMessage, error);
    }
  }

  private async createTicketUpdateNotification(
    connection: ConnectionRecord,
    input: {
      action: 'created' | 'updated';
      providerName: string;
      /** Internal externalTasks row id — sourceId for EXTERNAL_TASK is always the internal id. */
      taskId: string;
      externalKey: string;
      title: string;
      actionUrl?: string;
    },
  ): Promise<void> {
    await this.createTaskInboxNotification(
      connection,
      {
        type: input.action === 'created' ? 'TASK_CREATED' : 'TASK_UPDATED',
        title: `${input.externalKey} ${input.action}`,
        description: `${input.providerName}: ${input.title}`,
        taskId: input.taskId,
        actionUrl: input.actionUrl,
        metadata: {
          providerName: input.providerName,
          externalKey: input.externalKey,
          action: input.action,
        },
      },
      'Failed to create ticket update inbox notification',
    );
  }

  private async createTaskCommentedNotification(
    connection: ConnectionRecord,
    input: {
      providerName: string;
      /** Internal externalTasks row id — sourceId for EXTERNAL_TASK is always the internal id. */
      taskId: string;
      externalKey: string;
      title: string;
      actionUrl: string;
    },
  ): Promise<void> {
    await this.createTaskInboxNotification(
      connection,
      {
        type: 'TASK_COMMENTED',
        title: `New comment on ${input.externalKey}`,
        description: `${input.providerName}: ${input.title}`,
        taskId: input.taskId,
        actionUrl: input.actionUrl,
        metadata: {
          providerName: input.providerName,
          externalKey: input.externalKey,
        },
      },
      'Failed to create task-commented inbox notification',
    );
  }

  private async handleJiraIssueDeleted(
    connection: ConnectionRecord,
    externalId: string,
  ): Promise<void> {
    const existing = await this.externalTasksService.getTaskByExternalId(connection.id, externalId);
    if (!existing) return;

    await this.drizzle.db
      .update(externalTasks)
      .set({
        status: 'CANCELLED',
        lastSyncedAt: new Date(),
        syncVersion: existing.syncVersion + 1,
      })
      .where(eq(externalTasks.id, existing.id));

    this.logger.log(`Marked Jira issue as deleted: ${existing.externalKey}`);
  }

  private async handleJiraCommentEvent(
    connection: ConnectionRecord,
    payload: JiraWebhookPayload,
  ): Promise<void> {
    const commentData = payload.comment;
    const issueData = payload.issue;
    if (!commentData || !issueData) return;

    const event = payload.webhookEvent;

    if (event === 'comment_created') {
      const task = await this.externalTasksService.getTaskByExternalId(connection.id, issueData.id);
      if (!task) return;

      const author = commentData.author as { accountId?: string; displayName?: string } | undefined;

      await this.drizzle.db.insert(externalTaskComments).values({
        externalId: commentData.id as string,
        externalTaskId: task.id,
        externalUserId: author?.accountId ?? null,
        externalUserName: author?.displayName ?? null,
        body: typeof commentData.body === 'string' ? commentData.body : JSON.stringify(commentData.body),
        externalCreatedAt: commentData.created ? new Date(commentData.created as string) : null,
        externalUpdatedAt: commentData.updated ? new Date(commentData.updated as string) : null,
      });

      this.logger.log(`Cached Jira comment on ${task.externalKey}`);
      void this.createTaskCommentedNotification(connection, {
        providerName: 'Jira',
        taskId: task.id,
        externalKey: task.externalKey,
        title: task.title,
        actionUrl: task.externalUrl,
      });
    } else if (event === 'comment_updated') {
      await this.drizzle.db
        .update(externalTaskComments)
        .set({
          body: typeof commentData.body === 'string' ? commentData.body : JSON.stringify(commentData.body),
          externalUpdatedAt: commentData.updated ? new Date(commentData.updated as string) : null,
          lastSyncedAt: new Date(),
        })
        .where(eq(externalTaskComments.externalId, commentData.id as string));
    } else if (event === 'comment_deleted') {
      await this.drizzle.db
        .delete(externalTaskComments)
        .where(eq(externalTaskComments.externalId, commentData.id as string));
    }
  }

  private async findJiraConnection(payload: JiraWebhookPayload) {
    // Extract cloudId from issue self URL: https://api.atlassian.com/ex/jira/{cloudId}/rest/api/3/issue/...
    // or from on-premise: https://{site}.atlassian.net/rest/api/3/issue/...
    if (payload.issue?.self) {
      const cloudIdMatch = payload.issue.self.match(/\/ex\/jira\/([^/]+)\//);
      if (cloudIdMatch) {
        const cloudId = cloudIdMatch[1];
        const [conn] = await this.drizzle.db
          .select()
          .from(taskProviderConnections)
          .where(
            and(
              eq(taskProviderConnections.providerType, 'JIRA'),
              eq(taskProviderConnections.providerWorkspaceId, cloudId),
            ),
          )
          .limit(1);
        if (conn) return conn;
      }
    }

    this.logger.warn('Cannot determine Jira connection from webhook payload');
    return null;
  }

  private verifyJiraSignature(rawBody: string, signature: string, secret: string): boolean {
    const hmac = createHmac('sha256', secret);
    hmac.update(rawBody);
    const expected = hmac.digest('hex');
    if (signature.length !== expected.length) return false;
    return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  }

  /**
   * Verify JWT bearer token from Jira dynamic webhooks (OAuth 2.0 apps).
   * The token is signed with the app's client secret.
   * We verify the signature using HMAC-SHA256 (Atlassian's default for OAuth 2.0 webhooks).
   */
  private verifyJiraBearerToken(authorization: string): void {
    const clientSecret = this.configService.get<string>('JIRA_CLIENT_SECRET');
    if (!clientSecret) {
      this.logger.error('JIRA_CLIENT_SECRET not configured - cannot verify webhook JWT');
      throw new BadRequestException('Webhook verification not configured');
    }

    const token = authorization.replace(/^Bearer\s+/i, '');
    if (!token) {
      throw new BadRequestException('Missing bearer token');
    }

    // JWT structure: header.payload.signature (base64url encoded)
    const parts = token.split('.');
    if (parts.length !== 3) {
      throw new BadRequestException('Invalid Jira webhook JWT format');
    }

    const [header, payload, sig] = parts;
    const signatureInput = `${header}.${payload}`;
    const expectedSig = createHmac('sha256', clientSecret)
      .update(signatureInput)
      .digest('base64url');

    if (sig.length !== expectedSig.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) {
      throw new BadRequestException('Invalid Jira webhook JWT signature');
    }
  }

  private async updateCachedJiraTask(
    taskId: string,
    issue: { id: string; key: string; fields: Record<string, unknown> },
    currentSyncVersion: number,
  ): Promise<void> {
    const fields = issue.fields;
    const status = fields.status as { name: string; statusCategory?: { key: string } } | undefined;
    const priority = fields.priority as { name: string } | undefined;
    const assignee = fields.assignee as { accountId: string } | null | undefined;

    await this.drizzle.db
      .update(externalTasks)
      .set({
        title: fields.summary as string,
        description: typeof fields.description === 'string' ? fields.description : null,
        status: mapStatusFromJira(status?.name ?? 'To Do', status?.statusCategory?.key),
        priority: priority ? mapPriorityFromJira(priority.name) : 'NONE',
        assigneeExternalId: assignee?.accountId ?? null,
        dueDate: fields.duedate ? new Date(fields.duedate as string) : null,
        externalUpdatedAt: new Date(fields.updated as string),
        lastSyncedAt: new Date(),
        syncVersion: currentSyncVersion + 1,
      })
      .where(eq(externalTasks.id, taskId));
  }

  private async buildJiraIssueUrl(organizationId: string, issueKey: string): Promise<string> {
    const [site] = await this.drizzle.db
      .select({ siteUrl: jiraSites.jiraSiteUrl })
      .from(jiraSites)
      .where(eq(jiraSites.organizationId, organizationId))
      .limit(1);

    if (site?.siteUrl) {
      return `${site.siteUrl}/browse/${issueKey}`;
    }
    return `https://jira.atlassian.com/browse/${issueKey}`;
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

  private verifyLinearSignature(rawBody: string, signature: string, secret: string): boolean {
    const hmac = createHmac('sha256', secret);
    hmac.update(rawBody);
    const expected = hmac.digest('hex');
    if (signature.length !== expected.length) return false;
    return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  }

  private extractLinearProjectFields(issueData: Record<string, unknown>): {
    projectId: string | null;
    projectName: string | null;
  } {
    const team = issueData.team as { id?: string; name?: string } | undefined;
    const projectId =
      team?.id ?? (typeof issueData.teamId === 'string' ? issueData.teamId : null);
    const projectName = team?.name ?? null;
    return { projectId, projectName };
  }

  private async updateCachedTask(
    taskId: string,
    issueData: Record<string, unknown>,
  ): Promise<void> {
    const projectFields = this.extractLinearProjectFields(issueData);

    await this.drizzle.db
      .update(externalTasks)
      .set({
        title: issueData.title as string,
        description: (issueData.description as string) ?? null,
        status: this.mapLinearStatus(issueData),
        priority: mapPriorityFromLinear((issueData.priority as number) ?? 0),
        assigneeExternalId: (issueData.assigneeId as string) ?? null,
        dueDate: issueData.dueDate ? new Date(issueData.dueDate as string) : null,
        projectId: projectFields.projectId,
        projectName: projectFields.projectName,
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
