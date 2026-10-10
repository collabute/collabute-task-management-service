import {
  BadRequestException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  eq,
  and,
  asc,
  desc,
  sql,
  gte,
  lte,
  lt,
  or,
  isNotNull,
  isNull,
  ilike,
  notInArray,
  inArray,
  getTableColumns,
} from 'drizzle-orm';
import { DrizzleService } from '../database';
import {
  externalTasks,
  taskProviderConnections,
  providerUserMappings,
  users,
  type ExternalTask,
  type TaskProviderConnection,
} from '../database/schema';
import { TaskProviderFactoryService } from '../providers';
import { TokenEncryptionService, LinearTokenService } from '../common';
import { GatewayMemoryClient } from '../common/clients/gateway-memory.client';
import { runDbWithTransientRetry } from '../common/utils/db-transient-retry';
import { ContextPublisherService } from '../context-graph/context-publisher.service';
import { normalizeBacklogRiskActivityAt } from './backlog-risk.util';
import { shouldPublishBlockerTransition } from './blocker-signal.util';
import { AutoAssignService, type AssigneeSuggestion } from './auto-assign.service';
import {
  disconnectedExternalTaskSyncStatus,
  mapConnectionToExternalTaskSyncStatus,
  type ExternalTaskSyncStatus,
} from './external-task-sync-status.util';
import {
  describeSyncTaskError,
  shouldPersistSyncSuccess,
  summarizeSyncErrors,
} from './external-task-sync-outcome.util';
import type {
  NormalizedTask,
  TaskProviderType,
  ProviderConnectionConfig,
  NormalizedTaskStatus,
  NormalizedTaskPriority,
  TaskProvider,
} from '../providers/types';

export interface EnrichedAssigneeSuggestion extends AssigneeSuggestion {
  memberAvatarUrl: string | null;
  memberEmail: string;
}

export interface SyncResult {
  created: number;
  updated: number;
  deleted: number;
  errors: string[];
}

export type { ExternalTaskSyncStatus } from './external-task-sync-status.util';

export interface TaskReminderCandidate {
  task: ExternalTask;
  userId: string;
}

export interface BacklogRiskTask {
  id: string;
  externalKey: string;
  title: string;
  description: string | null;
  externalUrl: string;
  status: NormalizedTaskStatus;
  priority: NormalizedTaskPriority;
  projectId: string | null;
  projectName: string | null;
  dueDate: Date | null;
  activityAt: Date;
  staleDays: number;
}

export const EXTERNAL_TASK_LIST_DEFAULT_LIMIT = 100;
export const EXTERNAL_TASK_LIST_MAX_LIMIT = 200;

const SYNC_ERROR_MAX_LENGTH = 500;

/**
 * Overdue reminders only consider tasks that went overdue within this many
 * days. Without a floor, the first cron run after `overdueReminderSentAt`
 * was introduced would treat every historically-overdue task across every
 * org as "needs a reminder" and blast a backlog of emails at once. Tasks
 * overdue longer than this are treated as already-stale/abandoned and are
 * deliberately excluded, not a precision bug to fix further.
 */
const OVERDUE_LOOKBACK_DAYS = 30;

/** Default cap on rows returned per reminder-query run (see REMINDER queries below). */
const REMINDER_QUERY_DEFAULT_LIMIT = 50;

import type { LinearTokenSource } from '../common';
import { JiraTokenService } from '../common';

@Injectable()
export class ExternalTasksService {
  private readonly logger = new Logger(ExternalTasksService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly providerFactory: TaskProviderFactoryService,
    private readonly tokenEncryption: TokenEncryptionService,
    private readonly linearToken: LinearTokenService,
    private readonly jiraToken: JiraTokenService,
    private readonly gatewayMemory: GatewayMemoryClient,
    private readonly autoAssignService: AutoAssignService,
    private readonly contextPublisher: ContextPublisherService,
  ) {}

  /** Decrypt token, validate expiry, and create an initialized provider */
  private async getProviderForConnection(
    connection: TaskProviderConnection,
    organizationId: string,
  ) {
    if (connection.providerType === 'COLLABUTE') {
      const config: ProviderConnectionConfig = {
        organizationId,
        connectionId: connection.id,
        accessToken: 'native',
        providerWorkspaceId: connection.providerWorkspaceId,
      };
      return this.providerFactory.getProvider('COLLABUTE', config);
    }

    let resolvedConnection = connection;

    if (!this.linearToken.isTokenValid(connection.tokenExpiresAt)) {
      this.logger.warn(
        `Token expired for ${connection.providerType} connection in org ${organizationId}`,
      );
      if (connection.providerType === 'LINEAR') {
        resolvedConnection = await this.linearToken.refreshConnection(connection, organizationId);
      } else if (connection.providerType === 'JIRA') {
        resolvedConnection = await this.jiraToken.refreshConnection(connection, organizationId);
      } else {
        throw new BadRequestException(
          `${connection.providerType} access token expired. Please reconnect your workspace.`,
        );
      }
    }

    const decryptedToken = this.tokenEncryption.decrypt(resolvedConnection.accessToken);
    const config: ProviderConnectionConfig = {
      organizationId,
      connectionId: resolvedConnection.id,
      accessToken: decryptedToken,
      refreshToken: resolvedConnection.refreshToken
        ? this.tokenEncryption.decrypt(resolvedConnection.refreshToken)
        : undefined,
      tokenExpiresAt: resolvedConnection.tokenExpiresAt ?? undefined,
      providerWorkspaceId: resolvedConnection.providerWorkspaceId,
    };

    return this.providerFactory.getProvider(
      resolvedConnection.providerType as TaskProviderType,
      config,
    );
  }

  private async buildLinearProviderFromToken(
    organizationId: string,
    connection: TaskProviderConnection,
    accessToken: string,
  ): Promise<TaskProvider> {
    const config: ProviderConnectionConfig = {
      organizationId,
      connectionId: connection.id,
      accessToken,
      refreshToken: connection.refreshToken
        ? this.tokenEncryption.decrypt(connection.refreshToken)
        : undefined,
      tokenExpiresAt: connection.tokenExpiresAt ?? undefined,
    };

    return this.providerFactory.getProvider('LINEAR', config);
  }

  private async runWorkspaceLinearOperationWithRetry<T>(
    organizationId: string,
    connection: TaskProviderConnection,
    operation: (provider: TaskProvider) => Promise<T>,
  ): Promise<T> {
    const executeWithConnection = async (conn: TaskProviderConnection) => {
      const provider = await this.getProviderForConnection(conn, organizationId);
      this.logger.debug(
        `Executing Linear operation using workspace token for org ${organizationId}`,
      );
      return operation(provider);
    };

    try {
      return await executeWithConnection(connection);
    } catch (error) {
      if (this.linearToken.isReconnectRequiredError(error)) {
        throw error;
      }
      if (!this.linearToken.isLinearAuthError(error)) {
        throw error;
      }

      this.logger.warn(
        `Workspace token auth failed for org ${organizationId}; attempting one refresh retry`,
      );
      const refreshed = await this.linearToken.refreshConnection(connection, organizationId);

      try {
        return await executeWithConnection(refreshed);
      } catch (retryError) {
        if (
          this.linearToken.isReconnectRequiredError(retryError) ||
          this.linearToken.isLinearAuthError(retryError)
        ) {
          throw this.linearToken.buildReconnectException();
        }
        throw retryError;
      }
    }
  }

  private async runLinearOperationWithTokenPolicy<T>(
    organizationId: string,
    connection: TaskProviderConnection,
    operation: (provider: TaskProvider, tokenSource: LinearTokenSource) => Promise<T>,
  ): Promise<T> {
    const resolved = await this.linearToken.getValidToken(organizationId);

    if (resolved.tokenSource === 'agent') {
      try {
        const agentProvider = await this.buildLinearProviderFromToken(
          organizationId,
          connection,
          resolved.accessToken,
        );
        this.logger.debug(`Executing Linear operation using agent token for org ${organizationId}`);
        return await operation(agentProvider, 'agent');
      } catch (error) {
        if (!this.linearToken.isLinearAuthError(error)) {
          throw error;
        }
        if (resolved.tokenPolicy === 'agent_only') {
          throw this.linearToken.buildAgentInstallException();
        }
        this.logger.warn(
          `Agent token auth failed for org ${organizationId}; falling back to workspace token`,
        );
      }
    }

    return this.runWorkspaceLinearOperationWithRetry(organizationId, connection, (provider) =>
      operation(provider, 'workspace'),
    );
  }

  /**
   * Ensure the org has a synthetic Collabute native task connection.
   */
  async ensureCollabuteConnection(
    organizationId: string,
  ): Promise<TaskProviderConnection> {
    const existing = await this.getConnection(organizationId, 'COLLABUTE');
    if (existing) {
      return existing;
    }

    const encryptedToken = this.tokenEncryption.encrypt('collabute-native');
    const inserted = await this.drizzle.db
      .insert(taskProviderConnections)
      .values({
        organizationId,
        providerType: 'COLLABUTE',
        providerWorkspaceId: organizationId,
        providerWorkspaceName: 'Collabute',
        accessToken: encryptedToken,
        syncEnabled: false,
        defaultProjectName: 'Collabute Tasks',
      })
      .onConflictDoNothing()
      .returning();

    if (inserted[0]) {
      return inserted[0];
    }

    const created = await this.getConnection(organizationId, 'COLLABUTE');
    if (!created) {
      throw new InternalServerErrorException('Failed to initialize Collabute task storage');
    }

    return created;
  }

  /**
   * Get an initialized provider and connection for suggestion execution.
   * Resolves connection from connectionId or the org's default provider connection.
   */
  async getProviderForSuggestion(
    organizationId: string,
    providerType: TaskProviderType,
    connectionId?: string | null,
  ): Promise<{
    provider: TaskProvider;
    connection: TaskProviderConnection;
  } | null> {
    if (providerType === 'COLLABUTE') {
      const connection = await this.ensureCollabuteConnection(organizationId);
      const provider = await this.getProviderForConnection(connection, organizationId);
      return { provider, connection };
    }

    let connection: TaskProviderConnection | null;
    if (connectionId) {
      const [conn] = await this.drizzle.db
        .select()
        .from(taskProviderConnections)
        .where(
          and(
            eq(taskProviderConnections.id, connectionId),
            eq(taskProviderConnections.organizationId, organizationId),
          ),
        )
        .limit(1);
      connection = conn ?? null;
    } else {
      connection = await this.getConnection(organizationId, providerType);
    }

    if (!connection) return null;

    const provider = await this.getProviderForConnection(connection, organizationId);
    return { provider, connection };
  }

  /**
   * Get connection for an organization and provider type
   */
  async getConnection(
    organizationId: string,
    providerType: TaskProviderType,
  ): Promise<TaskProviderConnection | null> {
    const [connection] = await runDbWithTransientRetry(
      'get provider connection',
      () =>
        this.drizzle.db
          .select()
          .from(taskProviderConnections)
          .where(
            and(
              eq(taskProviderConnections.organizationId, organizationId),
              eq(taskProviderConnections.providerType, providerType),
            ),
          )
          .limit(1),
      {
        logger: this.logger,
        throwServiceUnavailableOnPersistentFailure: false,
      },
    );

    return connection ?? null;
  }

  /**
   * Check if a sync is currently in progress for an organization
   */
  async getSyncStatus(
    organizationId: string,
    providerType: TaskProviderType = 'LINEAR' as TaskProviderType,
  ): Promise<ExternalTaskSyncStatus> {
    if (providerType === 'COLLABUTE') {
      const connection = await this.ensureCollabuteConnection(organizationId);
      return mapConnectionToExternalTaskSyncStatus(connection);
    }

    const connection = await this.getConnection(organizationId, providerType);
    if (!connection) {
      return disconnectedExternalTaskSyncStatus(providerType);
    }

    return mapConnectionToExternalTaskSyncStatus(connection);
  }

  private truncateSyncError(message: string): string {
    return message.length > SYNC_ERROR_MAX_LENGTH
      ? `${message.slice(0, SYNC_ERROR_MAX_LENGTH)}...`
      : message;
  }

  private async recordSyncSuccess(connectionId: string): Promise<void> {
    const now = new Date();
    await this.drizzle.db
      .update(taskProviderConnections)
      .set({
        lastFullSyncAt: now,
        lastSyncSucceededAt: now,
        lastSyncError: null,
      })
      .where(eq(taskProviderConnections.id, connectionId));
  }

  private async recordSyncFailure(connectionId: string, message: string): Promise<void> {
    await this.drizzle.db
      .update(taskProviderConnections)
      .set({ lastSyncError: this.truncateSyncError(message) })
      .where(eq(taskProviderConnections.id, connectionId));
  }

  private async hydrateCollabuteAssigneeAvatars<T extends ExternalTask>(
    tasks: T[],
  ): Promise<T[]> {
    const needsHydration = tasks.filter(
      (task) =>
        task.providerType === 'COLLABUTE' &&
        !task.assigneeAvatarUrl &&
        task.assigneeUserId,
    );
    if (needsHydration.length === 0) {
      return tasks;
    }

    const userIds = [...new Set(needsHydration.map((task) => task.assigneeUserId!))];
    const userRows = await this.drizzle.db
      .select({ id: users.id, image: users.image })
      .from(users)
      .where(inArray(users.id, userIds));

    const imageByUserId = new Map(
      userRows.map((row) => [row.id, row.image ?? null] as const),
    );

    return tasks.map((task) => {
      if (
        task.providerType !== 'COLLABUTE' ||
        task.assigneeAvatarUrl ||
        !task.assigneeUserId
      ) {
        return task;
      }

      const image = imageByUserId.get(task.assigneeUserId);
      if (!image) {
        return task;
      }

      return { ...task, assigneeAvatarUrl: image };
    });
  }

  /**
   * List cached external tasks for an organization
   */
  async listTasks(
    organizationId: string,
    options?: {
      providerType?: TaskProviderType;
      status?: NormalizedTaskStatus;
      excludeCompleted?: boolean;
      limit?: number;
      offset?: number;
    },
  ): Promise<{ tasks: ExternalTask[]; total: number }> {
    const conditions = [eq(externalTasks.organizationId, organizationId)];

    if (options?.providerType) {
      conditions.push(eq(externalTasks.providerType, options.providerType));
    }

    if (options?.status) {
      conditions.push(eq(externalTasks.status, options.status));
    } else if (options?.excludeCompleted) {
      conditions.push(notInArray(externalTasks.status, ['DONE', 'CANCELLED']));
    }

    const limit = Math.min(
      options?.limit ?? EXTERNAL_TASK_LIST_DEFAULT_LIMIT,
      EXTERNAL_TASK_LIST_MAX_LIMIT,
    );
    const offset = options?.offset ?? 0;

    try {
      const whereClause = and(...conditions);
      const rows = await runDbWithTransientRetry(
        'list external tasks',
        () =>
          this.drizzle.db
            .select({
              ...getTableColumns(externalTasks),
              totalCount: sql<number>`count(*) over()::int`,
            })
            .from(externalTasks)
            .where(whereClause)
            .orderBy(sql`${externalTasks.externalUpdatedAt} DESC NULLS LAST`)
            .limit(limit)
            .offset(offset),
        {
          logger: this.logger,
          throwServiceUnavailableOnPersistentFailure: false,
        },
      );

      const tasks = await this.hydrateCollabuteAssigneeAvatars(
        rows.map(({ totalCount: _totalCount, ...task }) => task as ExternalTask),
      );
      let total = rows[0]?.totalCount ?? 0;

      // A page beyond the end has no row to carry the window count. Preserve
      // the existing pagination contract with a count fallback only for that
      // uncommon non-dashboard case. Offset zero always remains one query.
      if (rows.length === 0 && offset > 0) {
        const [countResult] = await this.drizzle.db
          .select({ count: sql<number>`count(*)::int` })
          .from(externalTasks)
          .where(whereClause);
        total = countResult?.count ?? 0;
      }

      return { tasks, total };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      this.logger.error(
        `Failed to list tasks for org ${organizationId}: ${errorMessage}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw new InternalServerErrorException('Failed to retrieve tasks');
    }
  }

  /**
   * Return the exact, bounded task population used by backlog-risk agents.
   * Scoping to the active provider connection prevents duplicate cached issues
   * from old/reconnected workspaces from inflating counts or tool payloads.
   */
  async getBacklogRiskTasks(
    organizationId: string,
    options: {
      providerType: TaskProviderType;
      projectId?: string;
      projectName?: string;
      staleDays: number;
      limit: number;
      offset: number;
      missingDueDate?: boolean;
    },
  ): Promise<{
    tasks: BacklogRiskTask[];
    ownerlessTotal: number;
    staleTotal: number;
    criteria: {
      providerType: TaskProviderType;
      projectId: string | null;
      projectName: string | null;
      staleDays: number;
      assignee: 'UNASSIGNED';
      dueDate: 'ANY' | 'MISSING';
      statusesExcluded: ['DONE', 'CANCELLED'];
    };
  }> {
    const connection = await this.getConnection(organizationId, options.providerType);
    const emptyCriteria = {
      providerType: options.providerType,
      projectId: options.projectId ?? null,
      projectName: options.projectName ?? null,
      staleDays: options.staleDays,
      assignee: 'UNASSIGNED' as const,
      dueDate: options.missingDueDate ? ('MISSING' as const) : ('ANY' as const),
      statusesExcluded: ['DONE', 'CANCELLED'] as ['DONE', 'CANCELLED'],
    };
    if (!connection) {
      return { tasks: [], ownerlessTotal: 0, staleTotal: 0, criteria: emptyCriteria };
    }

    const activityAt = sql<Date>`coalesce(${externalTasks.externalUpdatedAt}, ${externalTasks.externalCreatedAt}, ${externalTasks.createdAt})`;
    const cutoff = new Date(Date.now() - options.staleDays * 24 * 60 * 60 * 1000);
    const baseOwnerlessConditions = [
      eq(externalTasks.organizationId, organizationId),
      eq(externalTasks.connectionId, connection.id),
      eq(externalTasks.providerType, options.providerType),
      notInArray(externalTasks.status, ['DONE', 'CANCELLED']),
      isNull(externalTasks.assigneeExternalId),
      isNotNull(externalTasks.projectId),
    ];
    if (options.missingDueDate) {
      baseOwnerlessConditions.push(isNull(externalTasks.dueDate));
    }
    if (options.projectId) {
      baseOwnerlessConditions.push(eq(externalTasks.projectId, options.projectId));
    }
    if (options.projectName) {
      baseOwnerlessConditions.push(ilike(externalTasks.projectName, options.projectName));
    }
    const baseOwnerlessWhere = and(...baseOwnerlessConditions);

    const [selectedProject] = await this.drizzle.db
      .select({
        projectId: externalTasks.projectId,
        projectName: sql<string | null>`max(${externalTasks.projectName})`,
        staleTotal: sql<number>`count(*) filter (where ${activityAt} < ${cutoff})::int`,
        ownerlessTotal: sql<number>`count(*)::int`,
      })
      .from(externalTasks)
      .where(baseOwnerlessWhere)
      .groupBy(externalTasks.projectId)
      .orderBy(desc(sql`count(*) filter (where ${activityAt} < ${cutoff})`), desc(sql`count(*)`))
      .limit(1);

    if (!selectedProject?.projectId) {
      return { tasks: [], ownerlessTotal: 0, staleTotal: 0, criteria: emptyCriteria };
    }

    const criteria = {
      ...emptyCriteria,
      projectId: selectedProject.projectId,
      projectName: selectedProject.projectName,
    };
    const ownerlessWhere = and(
      ...baseOwnerlessConditions,
      eq(externalTasks.projectId, selectedProject.projectId),
    );
    const staleWhere = and(ownerlessWhere, lt(activityAt, cutoff));

    try {
      const [tasks, [ownerlessCount], [staleCount]] = await Promise.all([
        this.drizzle.db
          .select({
            id: externalTasks.id,
            externalKey: externalTasks.externalKey,
            title: externalTasks.title,
            description: externalTasks.description,
            externalUrl: externalTasks.externalUrl,
            status: externalTasks.status,
            priority: externalTasks.priority,
            projectId: externalTasks.projectId,
            projectName: externalTasks.projectName,
            dueDate: externalTasks.dueDate,
            activityAt,
          })
          .from(externalTasks)
          .where(staleWhere)
          .orderBy(
            asc(activityAt),
            desc(sql`case ${externalTasks.priority}
              when 'URGENT' then 5
              when 'HIGH' then 4
              when 'MEDIUM' then 3
              when 'LOW' then 2
              else 1
            end`),
          )
          .limit(options.limit)
          .offset(options.offset),
        this.drizzle.db
          .select({ count: sql<number>`count(*)::int` })
          .from(externalTasks)
          .where(ownerlessWhere),
        this.drizzle.db
          .select({ count: sql<number>`count(*)::int` })
          .from(externalTasks)
          .where(staleWhere),
      ]);

      return {
        tasks: tasks.map((task) => {
          const normalizedActivityAt = normalizeBacklogRiskActivityAt(task.activityAt, cutoff);

          return {
            ...task,
            activityAt: normalizedActivityAt,
            staleDays: Math.max(
              options.staleDays,
              Math.floor((Date.now() - normalizedActivityAt.getTime()) / (24 * 60 * 60 * 1000)),
            ),
          };
        }),
        ownerlessTotal: ownerlessCount?.count ?? 0,
        staleTotal: staleCount?.count ?? 0,
        criteria,
      };
    } catch (error) {
      this.logger.error(
        `Failed to get backlog-risk tasks for org ${organizationId}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw new InternalServerErrorException('Failed to retrieve backlog-risk tasks');
    }
  }

  /**
   * Get a single external task by ID
   */
  async getTask(taskId: string, organizationId?: string): Promise<ExternalTask | null> {
    try {
      const [task] = await this.drizzle.db
        .select()
        .from(externalTasks)
        .where(
          organizationId
            ? and(eq(externalTasks.id, taskId), eq(externalTasks.organizationId, organizationId))
            : eq(externalTasks.id, taskId),
        )
        .limit(1);

      if (!task) return null;

      const [hydrated] = await this.hydrateCollabuteAssigneeAvatars([task]);
      return hydrated ?? null;
    } catch (error) {
      this.logger.error(
        `Failed to get task ${taskId}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw new InternalServerErrorException('Failed to retrieve task');
    }
  }

  /**
   * Resolve a writable task by its Collabute ID or provider key.
   *
   * Joining the active provider connection prevents an obsolete cache row
   * from being selected after an integration is reconnected.
   */
  async getTaskByIdentifier(
    organizationId: string,
    taskIdentifier: string,
    providerType?: TaskProviderType,
  ): Promise<ExternalTask | null> {
    const trimmed = taskIdentifier.trim();
    if (!trimmed) return null;

    const conditions = [
      eq(externalTasks.organizationId, organizationId),
      or(
        eq(externalTasks.id, trimmed),
        sql`upper(${externalTasks.externalKey}) = ${trimmed.toUpperCase()}`,
      ),
    ];
    if (providerType) {
      conditions.push(eq(externalTasks.providerType, providerType));
    }

    try {
      const [row] = await this.drizzle.db
        .select({ task: externalTasks })
        .from(externalTasks)
        .innerJoin(
          taskProviderConnections,
          and(
            eq(taskProviderConnections.id, externalTasks.connectionId),
            eq(taskProviderConnections.organizationId, organizationId),
            eq(taskProviderConnections.providerType, externalTasks.providerType),
          ),
        )
        .where(and(...conditions))
        .orderBy(desc(externalTasks.externalUpdatedAt), desc(externalTasks.updatedAt))
        .limit(1);

      return row?.task ?? null;
    } catch (error) {
      this.logger.error(
        `Failed to resolve task identifier ${trimmed} for org ${organizationId}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw new InternalServerErrorException('Failed to retrieve task');
    }
  }

  /**
   * Get external task by external ID and connection
   */
  async getTaskByExternalId(
    connectionId: string,
    externalId: string,
  ): Promise<ExternalTask | null> {
    const [task] = await this.drizzle.db
      .select()
      .from(externalTasks)
      .where(
        and(eq(externalTasks.connectionId, connectionId), eq(externalTasks.externalId, externalId)),
      )
      .limit(1);

    return task ?? null;
  }

  /**
   * Persist a provider response in the Collabute task cache and return its
   * canonical internal identity. Suggestion execution talks to the selected
   * provider connection directly, so it must do this before emitting links to
   * `/api/external-tasks/:id`.
   */
  async cacheProviderTask(
    organizationId: string,
    connection: TaskProviderConnection,
    task: NormalizedTask,
    source?: TaskSourceLink,
  ): Promise<ExternalTask> {
    const lastSyncedAt = new Date();
    const sourceColumns = source ? toSourceColumns(source) : null;
    const [cached] = await this.drizzle.db
      .insert(externalTasks)
      .values({
        providerType: connection.providerType,
        connectionId: connection.id,
        externalId: task.externalId,
        externalKey: task.externalKey,
        externalUrl: task.externalUrl,
        title: task.title,
        description: task.description,
        status: task.status,
        priority: task.priority,
        assigneeUserId: task.assigneeUserId,
        assigneeExternalId: task.assigneeExternalId,
        assigneeName: task.assigneeName,
        assigneeAvatarUrl: task.assigneeAvatarUrl,
        reporterExternalId: task.reporterExternalId,
        dueDate: task.dueDate,
        projectId: task.projectId ?? null,
        projectName: task.projectName ?? null,
        providerMetadata: task.providerMetadata,
        syncDirection: 'outbound',
        lastSyncedAt,
        externalCreatedAt: task.externalCreatedAt,
        externalUpdatedAt: task.externalUpdatedAt,
        organizationId,
        ...sourceColumns,
      })
      .onConflictDoUpdate({
        target: [externalTasks.connectionId, externalTasks.externalId],
        set: {
          externalKey: task.externalKey,
          externalUrl: task.externalUrl,
          title: task.title,
          description: task.description,
          status: task.status,
          priority: task.priority,
          assigneeUserId: task.assigneeUserId,
          assigneeExternalId: task.assigneeExternalId,
          assigneeName: task.assigneeName,
          assigneeAvatarUrl: task.assigneeAvatarUrl,
          reporterExternalId: task.reporterExternalId,
          dueDate: task.dueDate,
          projectId: task.projectId ?? null,
          projectName: task.projectName ?? null,
          providerMetadata: task.providerMetadata,
          syncDirection: 'outbound',
          lastSyncedAt,
          externalCreatedAt: task.externalCreatedAt,
          externalUpdatedAt: task.externalUpdatedAt,
          syncVersion: sql`${externalTasks.syncVersion} + 1`,
          // A provider sync may have cached the ticket first; fill in where it
          // came from, but never overwrite an earlier link.
          ...(sourceColumns ? fillSourceColumns(sourceColumns) : {}),
        },
      })
      .returning();

    if (!cached) {
      throw new InternalServerErrorException('Failed to cache provider task');
    }

    return cached;
  }

  /**
   * Sync tasks from provider to local cache
   */
  async syncFromProvider(
    organizationId: string,
    providerType: TaskProviderType,
    options?: { projectId?: string; fullSync?: boolean },
  ): Promise<SyncResult> {
    const connection = await this.getConnection(organizationId, providerType);
    if (!connection) {
      throw new NotFoundException(`No ${providerType} connection found`);
    }

    if (!connection.syncEnabled) {
      const message = 'Sync disabled for this connection. Reconnect the integration.';
      return {
        created: 0,
        updated: 0,
        deleted: 0,
        errors: [message],
      };
    }

    const provider =
      providerType === ('LINEAR' as TaskProviderType)
        ? null
        : await this.getProviderForConnection(connection, organizationId);

    const result: SyncResult = {
      created: 0,
      updated: 0,
      deleted: 0,
      errors: [],
    };

    try {
      // Determine sync strategy
      const since = options?.fullSync ? undefined : connection.lastFullSyncAt;

      let tasks: NormalizedTask[];
      if (since) {
        tasks =
          providerType === ('LINEAR' as TaskProviderType)
            ? await this.runLinearOperationWithTokenPolicy(
                organizationId,
                connection,
                (resolvedProvider) => resolvedProvider.getTasksSince(since, options?.projectId),
              )
            : await provider!.getTasksSince(since, options?.projectId);
      } else {
        tasks = await this.fetchAllTasksForFullSync(
          organizationId,
          providerType,
          connection,
          provider,
          options?.projectId,
        );
      }

      this.logger.log(`Fetched ${tasks.length} tasks from ${providerType}`);

      // Upsert tasks to cache
      for (const task of tasks) {
        try {
          const existing = await this.getTaskByExternalId(connection.id, task.externalId);

          if (existing) {
            await this.drizzle.db
              .update(externalTasks)
              .set({
                title: task.title,
                description: task.description,
                status: task.status,
                priority: task.priority,
                assigneeExternalId: task.assigneeExternalId,
                assigneeName: task.assigneeName,
                assigneeAvatarUrl: task.assigneeAvatarUrl,
                dueDate: task.dueDate,
                projectId: task.projectId ?? null,
                projectName: task.projectName ?? null,
                externalUpdatedAt: task.externalUpdatedAt,
                lastSyncedAt: new Date(),
                syncVersion: existing.syncVersion + 1,
                providerMetadata: task.providerMetadata,
              })
              .where(eq(externalTasks.id, existing.id));
            result.updated++;
          } else {
            // Upsert instead of plain insert: a webhook handler or a
            // concurrently running sync can insert the same task between the
            // existence check above and this write. Conflicting on
            // (connection_id, external_id) folds that race into an update.
            const [created] = await this.drizzle.db
              .insert(externalTasks)
              .values({
                providerType,
                connectionId: connection.id,
                externalId: task.externalId,
                externalKey: task.externalKey,
                externalUrl: task.externalUrl,
                title: task.title,
                description: task.description,
                status: task.status,
                priority: task.priority,
                assigneeExternalId: task.assigneeExternalId,
                assigneeName: task.assigneeName,
                assigneeAvatarUrl: task.assigneeAvatarUrl,
                dueDate: task.dueDate,
                projectId: task.projectId ?? null,
                projectName: task.projectName ?? null,
                externalCreatedAt: task.externalCreatedAt,
                externalUpdatedAt: task.externalUpdatedAt,
                lastSyncedAt: new Date(),
                providerMetadata: task.providerMetadata,
                organizationId,
              })
              .onConflictDoUpdate({
                target: [externalTasks.connectionId, externalTasks.externalId],
                set: {
                  title: task.title,
                  description: task.description,
                  status: task.status,
                  priority: task.priority,
                  assigneeExternalId: task.assigneeExternalId,
                  assigneeName: task.assigneeName,
                  assigneeAvatarUrl: task.assigneeAvatarUrl,
                  dueDate: task.dueDate,
                  projectId: task.projectId ?? null,
                  projectName: task.projectName ?? null,
                  externalUpdatedAt: task.externalUpdatedAt,
                  lastSyncedAt: new Date(),
                  syncVersion: sql`${externalTasks.syncVersion} + 1`,
                  providerMetadata: task.providerMetadata,
                },
              })
              .returning();
            if (created) {
              void this.publishTaskBlockerSignal(organizationId, created.id, null, task).catch(
                (err) =>
                  this.logger.warn(
                    `Failed to publish blocker signal for ${task.externalKey}: ${err instanceof Error ? err.message : String(err)}`,
                  ),
              );
            }
            result.created++;
          }
        } catch (error) {
          const { userMessage, logDetail } = describeSyncTaskError(error);
          this.logger.error(`Failed to upsert task ${task.externalKey}: ${logDetail}`);
          result.errors.push(`Task ${task.externalKey}: ${userMessage}`);
        }
      }

      if (shouldPersistSyncSuccess(result.errors)) {
        await this.recordSyncSuccess(connection.id);
        this.logger.log(`Sync complete: ${result.created} created, ${result.updated} updated`);
      } else {
        const summary = summarizeSyncErrors(result.errors);
        await this.recordSyncFailure(connection.id, summary);
        this.logger.warn(summary);
      }
    } catch (error) {
      const { userMessage, logDetail } = describeSyncTaskError(error);
      result.errors.push(`Sync failed: ${userMessage}`);
      this.logger.error(`Sync failed: ${logDetail}`);
      await this.recordSyncFailure(connection.id, `Sync failed: ${userMessage}`);
    }

    return result;
  }

  private async fetchAllTasksForFullSync(
    organizationId: string,
    providerType: TaskProviderType,
    connection: TaskProviderConnection,
    provider: TaskProvider | null,
    projectId?: string,
  ): Promise<NormalizedTask[]> {
    const pageSize = 100;
    const maxPages = 500;

    const listAllForProject = async (
      resolvedProvider: TaskProvider,
      teamProjectId?: string,
    ): Promise<NormalizedTask[]> => {
      const collected: NormalizedTask[] = [];
      let cursor: string | undefined;
      let hasMore = true;
      let pages = 0;

      while (hasMore) {
        if (pages >= maxPages) {
          this.logger.warn(
            `Full sync pagination cap (${maxPages} pages) reached for project ${teamProjectId ?? 'all'}; stopping with ${collected.length} tasks. Possible non-advancing cursor or oversized workspace.`,
          );
          break;
        }
        const response = await resolvedProvider.listTasks({
          projectId: teamProjectId,
          limit: pageSize,
          cursor,
        });
        collected.push(...response.items);
        hasMore = response.hasMore;
        cursor = response.cursor;
        pages++;
      }

      return collected;
    };

    const listAllProjects = async (resolvedProvider: TaskProvider): Promise<NormalizedTask[]> => {
      if (projectId) {
        return listAllForProject(resolvedProvider, projectId);
      }

      const projects = await resolvedProvider.getProjects();
      const allTasks: NormalizedTask[] = [];
      for (const team of projects) {
        const teamTasks = await listAllForProject(resolvedProvider, team.externalId);
        allTasks.push(...teamTasks);
      }
      return allTasks;
    };

    if (providerType === ('LINEAR' as TaskProviderType)) {
      return this.runLinearOperationWithTokenPolicy(organizationId, connection, listAllProjects);
    }

    if (!provider) {
      throw new NotFoundException(`No ${providerType} provider`);
    }

    return listAllProjects(provider);
  }

  private async publishTaskBlockerSignal(
    organizationId: string,
    taskId: string,
    previous: {
      externalKey: string;
      title: string;
      description?: string | null;
      status: string;
    } | null,
    task: {
      externalKey: string;
      title: string;
      description?: string | null;
      status: string;
      priority: string;
    },
  ): Promise<void> {
    if (!shouldPublishBlockerTransition(previous, task)) return;

    const severity =
      task.priority === 'URGENT' ? 'urgent' : task.priority === 'HIGH' ? 'high' : 'medium';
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

  /**
   * Create a task in the external provider
   */
  async createInProvider(
    organizationId: string,
    providerType: TaskProviderType,
    input: {
      title: string;
      description?: string;
      priority?: NormalizedTaskPriority;
      assigneeExternalId?: string;
      dueDate?: Date;
      projectId?: string;
    },
  ): Promise<ExternalTask> {
    const isCollabute = providerType === 'COLLABUTE';
    const connection = isCollabute
      ? await this.ensureCollabuteConnection(organizationId)
      : await this.getConnection(organizationId, providerType);
    if (!connection) {
      throw new NotFoundException(`No ${providerType} connection found`);
    }

    const provider =
      providerType === ('LINEAR' as TaskProviderType)
        ? null
        : await this.getProviderForConnection(connection, organizationId);

    const projectId = isCollabute ? undefined : (input.projectId ?? connection.defaultProjectId);
    if (!isCollabute && !projectId) {
      throw new Error('No project/team ID specified');
    }

    this.logger.log(
      `External provider create start provider=${providerType} organizationId=${organizationId} payload=${JSON.stringify(
        {
          titleLength: input.title.length,
          hasDescription: Boolean(input.description),
          priority: input.priority,
          dueDate: input.dueDate?.toISOString(),
          projectId: projectId ?? null,
          projectIdSource: input.projectId ? 'request' : 'connection_default',
          hasAssigneeExternalId: Boolean(input.assigneeExternalId),
        },
      )}`,
    );

    const createInput = {
      title: input.title,
      description: input.description,
      priority: input.priority,
      assigneeExternalId: input.assigneeExternalId,
      assigneeUserId: isCollabute ? input.assigneeExternalId : undefined,
      dueDate: input.dueDate,
      projectId: projectId ?? undefined,
    };

    const created =
      providerType === ('LINEAR' as TaskProviderType)
        ? await this.runLinearOperationWithTokenPolicy(
            organizationId,
            connection,
            (resolvedProvider) => resolvedProvider.createTask(createInput),
          )
        : await provider!.createTask(createInput);

    if (isCollabute) {
      const cached = await this.cacheProviderTask(organizationId, connection, created);
      this.logger.log(
        `External provider create succeeded provider=${providerType} organizationId=${organizationId} externalKey=${created.externalKey}`,
      );
      return cached;
    }

    // Cache the created task
    const [inserted] = await this.drizzle.db
      .insert(externalTasks)
      .values({
        providerType,
        connectionId: connection.id,
        externalId: created.externalId,
        externalKey: created.externalKey,
        externalUrl: created.externalUrl,
        title: created.title,
        description: created.description,
        status: created.status,
        priority: created.priority,
        assigneeExternalId: created.assigneeExternalId,
        assigneeName: created.assigneeName,
        assigneeAvatarUrl: created.assigneeAvatarUrl,
        dueDate: created.dueDate,
        projectId: created.projectId ?? null,
        projectName: created.projectName ?? null,
        externalCreatedAt: created.externalCreatedAt,
        externalUpdatedAt: created.externalUpdatedAt,
        lastSyncedAt: new Date(),
        syncDirection: 'outbound',
        providerMetadata: created.providerMetadata,
        organizationId,
      })
      .returning();

    this.logger.log(
      `External provider create succeeded provider=${providerType} organizationId=${organizationId} externalKey=${created.externalKey}`,
    );

    return inserted;
  }

  /**
   * Create multiple tasks in the external provider.
   * Returns array of results (success + task, or failure + error) in same order as input.
   */
  async bulkCreateInProvider(
    organizationId: string,
    providerType: TaskProviderType,
    inputs: Array<{
      title: string;
      description?: string;
      priority?: NormalizedTaskPriority;
      assigneeExternalId?: string;
      dueDate?: Date;
      projectId?: string;
    }>,
  ): Promise<Array<{ success: true; task: ExternalTask } | { success: false; error: string }>> {
    const results = await Promise.allSettled(
      inputs.map((input) => this.createInProvider(organizationId, providerType, input)),
    );

    return results.map((r) => {
      if (r.status === 'fulfilled') {
        return { success: true as const, task: r.value };
      }
      return {
        success: false as const,
        error: this.formatProviderErrorForResult(r.reason),
      };
    });
  }

  private formatProviderErrorForResult(error: unknown): string {
    if (error instanceof HttpException) {
      const response = error.getResponse();
      if (response && typeof response === 'object') {
        const body = response as Record<string, unknown>;
        const nestedError =
          body.error && typeof body.error === 'object'
            ? (body.error as Record<string, unknown>)
            : null;
        const message =
          (typeof body.message === 'string' ? body.message : undefined) ??
          (typeof nestedError?.message === 'string' ? nestedError.message : undefined) ??
          error.message;
        const code =
          (typeof body.code === 'string' ? body.code : undefined) ??
          (typeof nestedError?.code === 'string' ? nestedError.code : undefined);
        return code ? `${code}: ${message}` : message;
      }
    }

    if (error instanceof Error) {
      return error.message;
    }

    return 'Unknown error';
  }

  /**
   * Update a task in the external provider
   */
  async updateInProvider(
    taskId: string,
    organizationId: string,
    updates: {
      title?: string;
      description?: string;
      status?: NormalizedTaskStatus;
      priority?: NormalizedTaskPriority;
      assigneeExternalId?: string;
      dueDate?: Date | null;
    },
  ): Promise<ExternalTask> {
    const task = await this.getTask(taskId, organizationId);
    if (!task) {
      throw new NotFoundException('External task not found');
    }

    const [connection] = await this.drizzle.db
      .select()
      .from(taskProviderConnections)
      .where(eq(taskProviderConnections.id, task.connectionId))
      .limit(1);

    if (!connection) {
      throw new NotFoundException('Provider connection not found');
    }

    const updated =
      connection.providerType === ('LINEAR' as TaskProviderType)
        ? await this.runLinearOperationWithTokenPolicy(
            task.organizationId,
            connection,
            (resolvedProvider) =>
              resolvedProvider.updateTask(task.externalId, {
                title: updates.title,
                description: updates.description,
                status: updates.status,
                priority: updates.priority,
                assigneeExternalId: updates.assigneeExternalId,
                dueDate: updates.dueDate,
              }),
          )
        : await (
            await this.getProviderForConnection(connection, task.organizationId)
          ).updateTask(task.externalId, {
            title: updates.title,
            description: updates.description,
            status: updates.status,
            priority: updates.priority,
            assigneeExternalId: updates.assigneeExternalId,
            dueDate: updates.dueDate,
          });

    // Update cache
    const [result] = await this.drizzle.db
      .update(externalTasks)
      .set({
        title: updated.title,
        description: updated.description,
        status: updated.status,
        priority: updated.priority,
        assigneeExternalId: updated.assigneeExternalId,
        assigneeName: updated.assigneeName,
        assigneeAvatarUrl: updated.assigneeAvatarUrl,
        dueDate: updated.dueDate,
        externalUpdatedAt: updated.externalUpdatedAt,
        lastSyncedAt: new Date(),
        syncVersion: task.syncVersion + 1,
      })
      .where(eq(externalTasks.id, taskId))
      .returning();

    return result;
  }

  /**
   * Get task statistics grouped by status
   */
  async getTaskStats(
    organizationId: string,
    providerType?: TaskProviderType,
  ): Promise<{
    total: number;
    byStatus: Record<string, number>;
    byPriority: Record<string, number>;
    overdue: number;
  }> {
    try {
      const conditions = [eq(externalTasks.organizationId, organizationId)];
      if (providerType) {
        conditions.push(eq(externalTasks.providerType, providerType));
      }

      const whereClause = and(...conditions);

      const [statusCounts, priorityCounts, [overdueResult]] = await Promise.all([
        this.drizzle.db
          .select({
            status: externalTasks.status,
            count: sql<number>`count(*)::int`,
          })
          .from(externalTasks)
          .where(whereClause)
          .groupBy(externalTasks.status),
        this.drizzle.db
          .select({
            priority: externalTasks.priority,
            count: sql<number>`count(*)::int`,
          })
          .from(externalTasks)
          .where(whereClause)
          .groupBy(externalTasks.priority),
        this.drizzle.db
          .select({ count: sql<number>`count(*)::int` })
          .from(externalTasks)
          .where(
            and(
              ...conditions,
              sql`${externalTasks.dueDate} < NOW()`,
              sql`${externalTasks.status} NOT IN ('DONE', 'CANCELLED')`,
            ),
          ),
      ]);

      const byStatus: Record<string, number> = {};
      let total = 0;
      for (const row of statusCounts) {
        byStatus[row.status] = row.count;
        total += row.count;
      }

      const byPriority: Record<string, number> = {};
      for (const row of priorityCounts) {
        byPriority[row.priority] = row.count;
      }

      return {
        total,
        byStatus,
        byPriority,
        overdue: overdueResult?.count ?? 0,
      };
    } catch (error) {
      this.logger.error(
        `Failed to get task stats for org ${organizationId}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw new InternalServerErrorException('Failed to retrieve task statistics');
    }
  }

  /**
   * Get tasks assigned to a specific user
   */
  async getMyTasks(
    organizationId: string,
    userId: string,
    options?: {
      providerType?: TaskProviderType;
      includeCompleted?: boolean;
      limit?: number;
    },
  ): Promise<{ tasks: ExternalTask[]; overdue: number }> {
    try {
      // Find the user's external IDs from provider mappings
      const mappings = await this.drizzle.db
        .select()
        .from(providerUserMappings)
        .where(eq(providerUserMappings.userId, userId));

      if (mappings.length === 0) {
        return { tasks: [], overdue: 0 };
      }

      const externalUserIds = mappings.map((m) => m.providerUserId);

      const conditions = [
        eq(externalTasks.organizationId, organizationId),
        or(...externalUserIds.map((id) => eq(externalTasks.assigneeExternalId, id))),
      ];

      if (options?.providerType) {
        conditions.push(eq(externalTasks.providerType, options.providerType));
      }

      if (!options?.includeCompleted) {
        conditions.push(sql`${externalTasks.status} NOT IN ('DONE', 'CANCELLED')`);
      }

      const tasks = await this.drizzle.db
        .select()
        .from(externalTasks)
        .where(and(...conditions))
        .orderBy(
          desc(externalTasks.priority),
          sql`${externalTasks.externalUpdatedAt} DESC NULLS LAST`,
        )
        .limit(options?.limit ?? 20);

      const overdue = tasks.filter((t) => t.dueDate && new Date(t.dueDate) < new Date()).length;

      return { tasks, overdue };
    } catch (error) {
      this.logger.error(
        `Failed to get tasks for user ${userId}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw new InternalServerErrorException('Failed to retrieve user tasks');
    }
  }

  /**
   * Get overdue tasks (due date in past, not done/cancelled)
   */
  async getOverdueTasks(
    organizationId: string,
    options?: {
      providerType?: TaskProviderType;
      limit?: number;
      groupByPriority?: boolean;
    },
  ): Promise<{ tasks: ExternalTask[]; total: number }> {
    try {
      const conditions = [
        eq(externalTasks.organizationId, organizationId),
        isNotNull(externalTasks.dueDate),
        sql`${externalTasks.dueDate} < NOW()`,
        sql`${externalTasks.status} NOT IN ('DONE', 'CANCELLED')`,
      ];

      if (options?.providerType) {
        conditions.push(eq(externalTasks.providerType, options.providerType));
      }

      const whereClause = and(...conditions);

      const [tasks, [countResult]] = await Promise.all([
        this.drizzle.db
          .select()
          .from(externalTasks)
          .where(whereClause)
          .orderBy(desc(externalTasks.priority), externalTasks.dueDate)
          .limit(options?.limit ?? 20),
        this.drizzle.db
          .select({ count: sql<number>`count(*)::int` })
          .from(externalTasks)
          .where(whereClause),
      ]);

      return { tasks, total: countResult?.count ?? 0 };
    } catch (error) {
      this.logger.error(
        `Failed to get overdue tasks for org ${organizationId}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw new InternalServerErrorException('Failed to retrieve overdue tasks');
    }
  }

  /**
   * Get tasks whose due date falls within the next `thresholdHours` hours,
   * that haven't already had a due-soon reminder sent, joined to the
   * Collabute user (via providerUserMappings) who should be notified.
   *
   * `assigneeUserId`/`assigneeExternalId` alone can't resolve a real
   * Collabute userId (assigneeUserId is never written), so this joins
   * through providerUserMappings on connectionId + providerUserId. The
   * innerJoin naturally excludes any task whose assignee has no mapping row.
   */
  async getTasksNeedingDueSoonReminder(
    thresholdHours: number,
    limit: number = REMINDER_QUERY_DEFAULT_LIMIT,
  ): Promise<TaskReminderCandidate[]> {
    const now = new Date();
    const threshold = new Date(now.getTime() + thresholdHours * 60 * 60 * 1000);

    // DISTINCT ON (task id): the reminder stamp lives on the task row, so each
    // task gets exactly one reminder even if provider_user_mappings holds more
    // than one Collabute user for the assignee's provider identity (possible
    // until a unique (connectionId, providerUserId) constraint lands in the
    // gateway-owned schema). Earliest-created mapping wins, deterministically.
    return this.drizzle.db
      .selectDistinctOn([externalTasks.id], {
        task: externalTasks,
        userId: providerUserMappings.userId,
      })
      .from(externalTasks)
      .innerJoin(
        providerUserMappings,
        and(
          eq(providerUserMappings.connectionId, externalTasks.connectionId),
          eq(providerUserMappings.providerUserId, externalTasks.assigneeExternalId),
        ),
      )
      .where(
        and(
          isNotNull(externalTasks.dueDate),
          gte(externalTasks.dueDate, now),
          lte(externalTasks.dueDate, threshold),
          notInArray(externalTasks.status, ['DONE', 'CANCELLED']),
          isNull(externalTasks.dueSoonReminderSentAt),
        ),
      )
      .orderBy(asc(externalTasks.id), asc(providerUserMappings.createdAt))
      .limit(limit);
  }

  /**
   * Get tasks whose due date is in the past (but not more than
   * `OVERDUE_LOOKBACK_DAYS` days ago), that haven't already had an overdue
   * reminder sent, joined to the Collabute user who should be notified.
   * Same connectionId+providerUserId join/exclusion as above.
   *
   * The lookback floor is deliberate: without it, the first run after
   * `overdueReminderSentAt` was introduced (NULL on every pre-existing row)
   * would treat every historically-overdue task as reminder-worthy in one
   * shot.
   */
  async getTasksNeedingOverdueReminder(
    limit: number = REMINDER_QUERY_DEFAULT_LIMIT,
  ): Promise<TaskReminderCandidate[]> {
    const now = new Date();
    const lookbackFloor = new Date(now.getTime() - OVERDUE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);

    // Same DISTINCT ON (task id) rationale as getTasksNeedingDueSoonReminder.
    return this.drizzle.db
      .selectDistinctOn([externalTasks.id], {
        task: externalTasks,
        userId: providerUserMappings.userId,
      })
      .from(externalTasks)
      .innerJoin(
        providerUserMappings,
        and(
          eq(providerUserMappings.connectionId, externalTasks.connectionId),
          eq(providerUserMappings.providerUserId, externalTasks.assigneeExternalId),
        ),
      )
      .where(
        and(
          isNotNull(externalTasks.dueDate),
          lt(externalTasks.dueDate, now),
          gte(externalTasks.dueDate, lookbackFloor),
          notInArray(externalTasks.status, ['DONE', 'CANCELLED']),
          isNull(externalTasks.overdueReminderSentAt),
        ),
      )
      .orderBy(asc(externalTasks.id), asc(providerUserMappings.createdAt))
      .limit(limit);
  }

  /** Mark due-soon reminders as sent for a batch of tasks (dedupe guard for the reminder cron). */
  async markDueSoonRemindersSent(taskIds: string[]): Promise<void> {
    if (taskIds.length === 0) return;
    await this.drizzle.db
      .update(externalTasks)
      .set({ dueSoonReminderSentAt: new Date() })
      .where(inArray(externalTasks.id, taskIds));
  }

  /** Mark overdue reminders as sent for a batch of tasks (dedupe guard for the reminder cron). */
  async markOverdueRemindersSent(taskIds: string[]): Promise<void> {
    if (taskIds.length === 0) return;
    await this.drizzle.db
      .update(externalTasks)
      .set({ overdueReminderSentAt: new Date() })
      .where(inArray(externalTasks.id, taskIds));
  }

  /**
   * Get recently updated tasks (activity feed)
   */
  async getRecentActivity(
    organizationId: string,
    options?: {
      providerType?: TaskProviderType;
      hoursAgo?: number;
      limit?: number;
    },
  ): Promise<ExternalTask[]> {
    try {
      const hoursAgo = options?.hoursAgo ?? 24;
      const since = new Date(Date.now() - hoursAgo * 60 * 60 * 1000);

      const conditions = [
        eq(externalTasks.organizationId, organizationId),
        gte(externalTasks.externalUpdatedAt, since),
      ];

      if (options?.providerType) {
        conditions.push(eq(externalTasks.providerType, options.providerType));
      }

      return await this.drizzle.db
        .select()
        .from(externalTasks)
        .where(and(...conditions))
        .orderBy(sql`${externalTasks.externalUpdatedAt} DESC NULLS LAST`)
        .limit(options?.limit ?? 20);
    } catch (error) {
      this.logger.error(
        `Failed to get recent activity for org ${organizationId}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw new InternalServerErrorException('Failed to retrieve recent activity');
    }
  }

  /**
   * Get team members from provider
   */
  async getTeamMembers(
    organizationId: string,
    providerType: TaskProviderType,
  ): Promise<Array<{ externalId: string; displayName: string; email: string | null }>> {
    const connection =
      providerType === 'COLLABUTE'
        ? await this.ensureCollabuteConnection(organizationId)
        : await this.getConnection(organizationId, providerType);
    if (!connection) {
      return [];
    }

    const projectId = connection.defaultProjectId ?? undefined;

    try {
      if (providerType === ('LINEAR' as TaskProviderType)) {
        return await this.runLinearOperationWithTokenPolicy(
          organizationId,
          connection,
          (resolvedProvider) => resolvedProvider.getUsers(projectId),
        );
      }

      const provider = await this.getProviderForConnection(connection, organizationId);
      return await provider.getUsers(projectId);
    } catch (error) {
      if (
        this.linearToken.isReconnectRequiredError(error) ||
        this.linearToken.isLinearAuthError(error)
      ) {
        throw this.linearToken.buildReconnectException();
      }
      this.logger.error(`Failed to get team members: ${error}`);
      throw error;
    }
  }

  /**
   * Get AI-powered assignee suggestions for a task.
   * Combines Linear team members, memory graph context, and AI reasoning.
   */
  async getAutoAssignSuggestions(
    organizationId: string,
    taskId: string,
  ): Promise<EnrichedAssigneeSuggestion[]> {
    const task = await this.getTask(taskId);
    if (!task) {
      throw new NotFoundException('External task not found');
    }

    // Fetch team members and graph context in parallel
    const [teamMembers, graphResponse] = await Promise.all([
      this.getTeamMembers(organizationId, task.providerType as TaskProviderType).catch((error) => {
        // Re-throw auth/expiry errors so the client sees them
        if (error instanceof BadRequestException || this.linearToken.isLinearAuthError(error))
          throw error;
        this.logger.error(`Failed to get team members for auto-assign: ${error}`);
        return [] as Awaited<ReturnType<typeof this.getTeamMembers>>;
      }),
      this.gatewayMemory.getAutoAssignContext({
        organizationId,
        taskTitle: task.title,
        taskDescription: task.description ?? undefined,
      }),
    ]);

    if (teamMembers.length === 0) {
      this.logger.warn('No team members found for auto-assign');
      return [];
    }

    // Build avatar/email lookup from team members
    const memberLookup = new Map(
      teamMembers.map((m) => [
        m.externalId,
        {
          avatarUrl: (m as { avatarUrl?: string }).avatarUrl ?? null,
          email: m.email ?? '',
        },
      ]),
    );

    const suggestions = await this.autoAssignService.suggestAssignees(
      {
        id: task.id,
        title: task.title,
        description: task.description,
        status: task.status,
        priority: task.priority,
      },
      teamMembers.map((m) => ({
        externalId: m.externalId,
        displayName: m.displayName,
        email: m.email,
        avatarUrl: (m as { avatarUrl?: string }).avatarUrl,
      })),
      graphResponse.memberContexts,
      organizationId,
    );

    // Enrich suggestions with avatar URLs and emails
    return suggestions.map((s) => {
      const member = memberLookup.get(s.memberExternalId);
      return {
        ...s,
        memberAvatarUrl: member?.avatarUrl ?? null,
        memberEmail: member?.email ?? '',
      };
    });
  }
}

/** Where a ticket Collabute filed came from (a meeting follow-up or smart action). */
export interface TaskSourceLink {
  meetingId?: string | null;
  suggestionId?: string | null;
  actionId?: string | null;
  segmentId?: string | null;
  startTime?: number | null;
}

function toSourceColumns(source: TaskSourceLink) {
  return {
    sourceMeetingId: source.meetingId ?? null,
    sourceSuggestionId: source.suggestionId ?? null,
    sourceActionId: source.actionId ?? null,
    sourceSegmentId: source.segmentId ?? null,
    sourceStartTime: source.startTime ?? null,
  };
}

function fillSourceColumns(columns: ReturnType<typeof toSourceColumns>) {
  return {
    sourceMeetingId: sql`coalesce(${externalTasks.sourceMeetingId}, ${columns.sourceMeetingId})`,
    sourceSuggestionId: sql`coalesce(${externalTasks.sourceSuggestionId}, ${columns.sourceSuggestionId})`,
    sourceActionId: sql`coalesce(${externalTasks.sourceActionId}, ${columns.sourceActionId})`,
    sourceSegmentId: sql`coalesce(${externalTasks.sourceSegmentId}, ${columns.sourceSegmentId})`,
    sourceStartTime: sql`coalesce(${externalTasks.sourceStartTime}, ${columns.sourceStartTime}::real)`,
  };
}
