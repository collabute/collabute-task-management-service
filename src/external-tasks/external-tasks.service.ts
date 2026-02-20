import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq, and, desc, sql, gte, or, isNotNull } from 'drizzle-orm';
import { DrizzleService } from '../database';
import {
  externalTasks,
  linearAgentInstallations,
  taskProviderConnections,
  providerUserMappings,
  type ExternalTask,
  type TaskProviderConnection,
} from '../database/schema';
import { TaskProviderFactoryService } from '../providers';
import { TokenEncryptionService } from '../common';
import { GatewayMemoryClient } from '../common/clients/gateway-memory.client';
import {
  AutoAssignService,
  type AssigneeSuggestion,
} from './auto-assign.service';
import type {
  NormalizedTask,
  TaskProviderType,
  ProviderConnectionConfig,
  ListTasksOptions,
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

/** Buffer before actual expiry to avoid race conditions */
const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;
const LINEAR_TOKEN_URL = 'https://api.linear.app/oauth/token';
const LINEAR_RECONNECT_REQUIRED_CODE = 'LINEAR_RECONNECT_REQUIRED';
const LINEAR_AGENT_INSTALL_REQUIRED_CODE = 'LINEAR_AGENT_INSTALL_REQUIRED';

type LinearTokenPolicy =
  | 'agent_first_fallback'
  | 'workspace_only'
  | 'agent_only';
type LinearTokenSource = 'agent' | 'workspace';

interface LinearTokenRefreshResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
}

@Injectable()
export class ExternalTasksService {
  private readonly logger = new Logger(ExternalTasksService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly providerFactory: TaskProviderFactoryService,
    private readonly tokenEncryption: TokenEncryptionService,
    private readonly gatewayMemory: GatewayMemoryClient,
    private readonly autoAssignService: AutoAssignService,
    private readonly configService: ConfigService,
  ) {}

  /** Validate that a stored token has not expired */
  private isTokenValid(expiresAt: Date | null): boolean {
    if (!expiresAt) return true; // No expiry means non-expiring token
    return expiresAt.getTime() > Date.now() + TOKEN_EXPIRY_BUFFER_MS;
  }

  /** Decrypt token, validate expiry, and create an initialized provider */
  private async getProviderForConnection(
    connection: TaskProviderConnection,
    organizationId: string,
  ) {
    let resolvedConnection = connection;

    if (!this.isTokenValid(connection.tokenExpiresAt)) {
      this.logger.warn(
        `Token expired for ${connection.providerType} connection in org ${organizationId}`,
      );
      if (connection.providerType === 'LINEAR') {
        resolvedConnection = await this.refreshLinearConnection(
          connection,
          organizationId,
        );
      } else {
        throw new BadRequestException(
          `${connection.providerType} access token expired. Please reconnect your workspace.`,
        );
      }
    }

    const decryptedToken = this.tokenEncryption.decrypt(
      resolvedConnection.accessToken,
    );
    const config: ProviderConnectionConfig = {
      organizationId,
      connectionId: resolvedConnection.id,
      accessToken: decryptedToken,
      refreshToken: resolvedConnection.refreshToken
        ? this.tokenEncryption.decrypt(resolvedConnection.refreshToken)
        : undefined,
      tokenExpiresAt: resolvedConnection.tokenExpiresAt ?? undefined,
    };

    return this.providerFactory.getProvider(
      resolvedConnection.providerType as TaskProviderType,
      config,
    );
  }

  private buildReconnectRequiredException(providerType: string) {
    return new BadRequestException({
      code: LINEAR_RECONNECT_REQUIRED_CODE,
      message: `${providerType} access token expired. Please reconnect your workspace.`,
    });
  }

  private buildAgentInstallRequiredException() {
    return new BadRequestException({
      code: LINEAR_AGENT_INSTALL_REQUIRED_CODE,
      message:
        'Linear agent installation is required for this operation. Please install or re-enable the Linear agent.',
    });
  }

  private getLinearTokenPolicy(): LinearTokenPolicy {
    const configured = this.configService
      .get<string>('LINEAR_TOKEN_POLICY')
      ?.toLowerCase();

    if (
      configured === 'agent_first_fallback' ||
      configured === 'workspace_only' ||
      configured === 'agent_only'
    ) {
      return configured;
    }

    return 'agent_first_fallback';
  }

  private extractErrorMessage(error: unknown): string {
    if (error instanceof BadRequestException) {
      const response = error.getResponse();
      if (typeof response === 'string') return response;
      if (response && typeof response === 'object' && 'message' in response) {
        const message = (response as { message?: unknown }).message;
        if (typeof message === 'string') return message;
      }
    }

    if (error instanceof Error) return error.message;

    return String(error);
  }

  private isLinearAuthError(error: unknown): boolean {
    const message = this.extractErrorMessage(error).toLowerCase();
    return (
      message.includes('authentication required') ||
      message.includes('not authenticated') ||
      message.includes('authentication_error') ||
      message.includes('unauthorized') ||
      message.includes('invalid or expired') ||
      message.includes('access token is invalid') ||
      message.includes('access token expired')
    );
  }

  private isReconnectRequiredError(error: unknown): boolean {
    if (!(error instanceof BadRequestException)) return false;

    const response = error.getResponse();
    if (!response || typeof response !== 'object') return false;
    return (
      (response as { code?: string }).code === LINEAR_RECONNECT_REQUIRED_CODE
    );
  }

  private async getActiveLinearAgentToken(
    organizationId: string,
  ): Promise<string | null> {
    const [installation] = await this.drizzle.db
      .select({ accessToken: linearAgentInstallations.accessToken })
      .from(linearAgentInstallations)
      .where(
        and(
          eq(linearAgentInstallations.organizationId, organizationId),
          eq(linearAgentInstallations.isActive, true),
        ),
      )
      .limit(1);

    if (!installation?.accessToken) {
      return null;
    }

    return this.tokenEncryption.decrypt(installation.accessToken);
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
      const provider = await this.getProviderForConnection(
        conn,
        organizationId,
      );
      this.logger.debug(
        `Executing Linear operation using workspace token for org ${organizationId}`,
      );
      return operation(provider);
    };

    try {
      return await executeWithConnection(connection);
    } catch (error) {
      if (this.isReconnectRequiredError(error)) {
        throw error;
      }
      if (!this.isLinearAuthError(error)) {
        throw error;
      }

      this.logger.warn(
        `Workspace token auth failed for org ${organizationId}; attempting one refresh retry`,
      );
      const refreshed = await this.refreshLinearConnection(
        connection,
        organizationId,
      );

      try {
        return await executeWithConnection(refreshed);
      } catch (retryError) {
        if (
          this.isReconnectRequiredError(retryError) ||
          this.isLinearAuthError(retryError)
        ) {
          throw this.buildReconnectRequiredException(connection.providerType);
        }
        throw retryError;
      }
    }
  }

  private async runLinearOperationWithTokenPolicy<T>(
    organizationId: string,
    connection: TaskProviderConnection,
    operation: (
      provider: TaskProvider,
      tokenSource: LinearTokenSource,
    ) => Promise<T>,
  ): Promise<T> {
    const policy = this.getLinearTokenPolicy();

    if (policy !== 'workspace_only') {
      const agentToken = await this.getActiveLinearAgentToken(organizationId);
      if (agentToken) {
        try {
          const agentProvider = await this.buildLinearProviderFromToken(
            organizationId,
            connection,
            agentToken,
          );
          this.logger.debug(
            `Executing Linear operation using agent token for org ${organizationId}`,
          );
          return await operation(agentProvider, 'agent');
        } catch (error) {
          if (!this.isLinearAuthError(error)) {
            throw error;
          }

          if (policy === 'agent_only') {
            throw this.buildAgentInstallRequiredException();
          }

          this.logger.warn(
            `Agent token auth failed for org ${organizationId}; falling back to workspace token`,
          );
        }
      } else if (policy === 'agent_only') {
        throw this.buildAgentInstallRequiredException();
      }
    }

    return this.runWorkspaceLinearOperationWithRetry(
      organizationId,
      connection,
      (provider) => operation(provider, 'workspace'),
    );
  }

  private async refreshLinearConnection(
    connection: TaskProviderConnection,
    organizationId: string,
  ): Promise<TaskProviderConnection> {
    if (!connection.refreshToken) {
      throw this.buildReconnectRequiredException(connection.providerType);
    }

    const clientId = this.configService.get<string>('LINEAR_CLIENT_ID');
    const clientSecret = this.configService.get<string>('LINEAR_CLIENT_SECRET');
    if (!clientId || !clientSecret) {
      this.logger.error(
        `Missing LINEAR_CLIENT_ID/LINEAR_CLIENT_SECRET; cannot refresh token for org ${organizationId}`,
      );
      throw this.buildReconnectRequiredException(connection.providerType);
    }

    try {
      const decryptedRefreshToken = this.tokenEncryption.decrypt(
        connection.refreshToken,
      );

      const response = await fetch(LINEAR_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: 'refresh_token',
          refresh_token: decryptedRefreshToken,
        }),
      });

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        this.logger.warn(
          `Linear token refresh failed for org ${organizationId}: ${response.status} ${errorBody}`,
        );
        throw this.buildReconnectRequiredException(connection.providerType);
      }

      const tokenData = (await response.json()) as LinearTokenRefreshResponse;
      if (!tokenData.access_token) {
        this.logger.warn(
          `Linear token refresh returned no access token for org ${organizationId}`,
        );
        throw this.buildReconnectRequiredException(connection.providerType);
      }

      const encryptedAccessToken = this.tokenEncryption.encrypt(
        tokenData.access_token,
      );
      const encryptedRefreshToken = tokenData.refresh_token
        ? this.tokenEncryption.encrypt(tokenData.refresh_token)
        : connection.refreshToken;
      const tokenExpiresAt = tokenData.expires_in
        ? new Date(Date.now() + tokenData.expires_in * 1000)
        : null;

      const [updatedConnection] = await this.drizzle.db
        .update(taskProviderConnections)
        .set({
          accessToken: encryptedAccessToken,
          refreshToken: encryptedRefreshToken,
          tokenExpiresAt,
        })
        .where(eq(taskProviderConnections.id, connection.id))
        .returning();

      if (!updatedConnection) {
        throw this.buildReconnectRequiredException(connection.providerType);
      }

      this.logger.log(
        `Refreshed Linear access token for org ${organizationId}`,
      );
      return updatedConnection;
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      this.logger.error(
        `Failed to refresh Linear token for org ${organizationId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw this.buildReconnectRequiredException(connection.providerType);
    }
  }

  /**
   * Get an initialized provider and connection for suggestion execution.
   * Resolves connection from connectionId or org's default for providerType.
   * Used by SuggestionExecutorService when approving suggestions.
   */
  async getProviderForSuggestion(
    organizationId: string,
    providerType: TaskProviderType,
    connectionId?: string | null,
  ): Promise<{
    provider: TaskProvider;
    connection: TaskProviderConnection;
  } | null> {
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
    const provider = await this.getProviderForConnection(
      connection,
      organizationId,
    );
    return { provider, connection };
  }

  /**
   * Get connection for an organization and provider type
   */
  async getConnection(
    organizationId: string,
    providerType: TaskProviderType,
  ): Promise<TaskProviderConnection | null> {
    const [connection] = await this.drizzle.db
      .select()
      .from(taskProviderConnections)
      .where(
        and(
          eq(taskProviderConnections.organizationId, organizationId),
          eq(taskProviderConnections.providerType, providerType),
        ),
      )
      .limit(1);

    return connection ?? null;
  }

  /**
   * Check if a sync is currently in progress for an organization
   */
  async getSyncStatus(
    organizationId: string,
    providerType: TaskProviderType = 'LINEAR' as TaskProviderType,
  ): Promise<{ inProgress: boolean }> {
    const connection = await this.getConnection(organizationId, providerType);
    return { inProgress: connection?.syncInProgress ?? false };
  }

  /**
   * List cached external tasks for an organization
   */
  async listTasks(
    organizationId: string,
    options?: {
      providerType?: TaskProviderType;
      status?: NormalizedTaskStatus;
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
    }

    try {
      const whereClause = and(...conditions);
      const { tasks, countResult } = await this.drizzle.db.transaction(
        async (tx) => {
          const tasks = await tx
            .select()
            .from(externalTasks)
            .where(whereClause)
            .orderBy(sql`${externalTasks.externalUpdatedAt} DESC NULLS LAST`)
            .limit(options?.limit ?? 50)
            .offset(options?.offset ?? 0);

          const [countResult] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(externalTasks)
            .where(whereClause);

          return { tasks, countResult };
        },
      );

      return { tasks, total: countResult?.count ?? 0 };
    } catch (error) {
      const errorMessage =
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error);
      this.logger.error(
        `Failed to list tasks for org ${organizationId}: ${errorMessage}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw new InternalServerErrorException('Failed to retrieve tasks');
    }
  }

  /**
   * Get a single external task by ID
   */
  async getTask(taskId: string): Promise<ExternalTask | null> {
    try {
      const [task] = await this.drizzle.db
        .select()
        .from(externalTasks)
        .where(eq(externalTasks.id, taskId))
        .limit(1);

      return task ?? null;
    } catch (error) {
      this.logger.error(
        `Failed to get task ${taskId}`,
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
        and(
          eq(externalTasks.connectionId, connectionId),
          eq(externalTasks.externalId, externalId),
        ),
      )
      .limit(1);

    return task ?? null;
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
                (resolvedProvider) =>
                  resolvedProvider.getTasksSince(since, options?.projectId),
              )
            : await provider!.getTasksSince(since, options?.projectId);
      } else {
        const listOptions: ListTasksOptions = {
          projectId:
            options?.projectId ?? connection.defaultProjectId ?? undefined,
          limit: 100,
        };
        const response =
          providerType === ('LINEAR' as TaskProviderType)
            ? await this.runLinearOperationWithTokenPolicy(
                organizationId,
                connection,
                (resolvedProvider) => resolvedProvider.listTasks(listOptions),
              )
            : await provider!.listTasks(listOptions);
        tasks = response.items;
      }

      this.logger.log(`Fetched ${tasks.length} tasks from ${providerType}`);

      // Upsert tasks to cache
      for (const task of tasks) {
        try {
          const existing = await this.getTaskByExternalId(
            connection.id,
            task.externalId,
          );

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
                externalUpdatedAt: task.externalUpdatedAt,
                lastSyncedAt: new Date(),
                syncVersion: existing.syncVersion + 1,
                providerMetadata: task.providerMetadata,
              })
              .where(eq(externalTasks.id, existing.id));
            result.updated++;
          } else {
            await this.drizzle.db.insert(externalTasks).values({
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
              externalCreatedAt: task.externalCreatedAt,
              externalUpdatedAt: task.externalUpdatedAt,
              lastSyncedAt: new Date(),
              providerMetadata: task.providerMetadata,
              organizationId,
            });
            result.created++;
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Unknown error';
          result.errors.push(`Task ${task.externalKey}: ${msg}`);
        }
      }

      // Update last sync timestamp
      await this.drizzle.db
        .update(taskProviderConnections)
        .set({ lastFullSyncAt: new Date() })
        .where(eq(taskProviderConnections.id, connection.id));

      this.logger.log(
        `Sync complete: ${result.created} created, ${result.updated} updated`,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      result.errors.push(`Sync failed: ${msg}`);
      this.logger.error(`Sync failed: ${msg}`);
    }

    return result;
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
    const connection = await this.getConnection(organizationId, providerType);
    if (!connection) {
      throw new NotFoundException(`No ${providerType} connection found`);
    }

    const provider =
      providerType === ('LINEAR' as TaskProviderType)
        ? null
        : await this.getProviderForConnection(connection, organizationId);

    const projectId = input.projectId ?? connection.defaultProjectId;
    if (!projectId) {
      throw new Error('No project/team ID specified');
    }

    const created =
      providerType === ('LINEAR' as TaskProviderType)
        ? await this.runLinearOperationWithTokenPolicy(
            organizationId,
            connection,
            (resolvedProvider) =>
              resolvedProvider.createTask({
                title: input.title,
                description: input.description,
                priority: input.priority,
                assigneeExternalId: input.assigneeExternalId,
                dueDate: input.dueDate,
                projectId,
              }),
          )
        : await provider!.createTask({
            title: input.title,
            description: input.description,
            priority: input.priority,
            assigneeExternalId: input.assigneeExternalId,
            dueDate: input.dueDate,
            projectId,
          });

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
        externalCreatedAt: created.externalCreatedAt,
        externalUpdatedAt: created.externalUpdatedAt,
        lastSyncedAt: new Date(),
        syncDirection: 'outbound',
        providerMetadata: created.providerMetadata,
        organizationId,
      })
      .returning();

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
  ): Promise<
    Array<
      { success: true; task: ExternalTask } | { success: false; error: string }
    >
  > {
    const results = await Promise.allSettled(
      inputs.map((input) =>
        this.createInProvider(organizationId, providerType, input),
      ),
    );

    return results.map((r) => {
      if (r.status === 'fulfilled') {
        return { success: true as const, task: r.value };
      }
      return {
        success: false as const,
        error: r.reason?.message ?? 'Unknown error',
      };
    });
  }

  /**
   * Update a task in the external provider
   */
  async updateInProvider(
    taskId: string,
    updates: {
      title?: string;
      description?: string;
      status?: NormalizedTaskStatus;
      priority?: NormalizedTaskPriority;
      assigneeExternalId?: string;
      dueDate?: Date | null;
    },
  ): Promise<ExternalTask> {
    const task = await this.getTask(taskId);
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

      const [statusCounts, priorityCounts, [overdueResult]] = await Promise.all(
        [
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
        ],
      );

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
      throw new InternalServerErrorException(
        'Failed to retrieve task statistics',
      );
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
        or(
          ...externalUserIds.map((id) =>
            eq(externalTasks.assigneeExternalId, id),
          ),
        ),
      ];

      if (options?.providerType) {
        conditions.push(eq(externalTasks.providerType, options.providerType));
      }

      if (!options?.includeCompleted) {
        conditions.push(
          sql`${externalTasks.status} NOT IN ('DONE', 'CANCELLED')`,
        );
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

      const overdue = tasks.filter(
        (t) => t.dueDate && new Date(t.dueDate) < new Date(),
      ).length;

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
      throw new InternalServerErrorException(
        'Failed to retrieve overdue tasks',
      );
    }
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
      throw new InternalServerErrorException(
        'Failed to retrieve recent activity',
      );
    }
  }

  /**
   * Get team members from provider
   */
  async getTeamMembers(
    organizationId: string,
    providerType: TaskProviderType,
  ): Promise<
    Array<{ externalId: string; displayName: string; email: string | null }>
  > {
    const connection = await this.getConnection(organizationId, providerType);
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

      const provider = await this.getProviderForConnection(
        connection,
        organizationId,
      );
      return await provider.getUsers(projectId);
    } catch (error) {
      if (
        this.isReconnectRequiredError(error) ||
        this.isLinearAuthError(error)
      ) {
        throw this.buildReconnectRequiredException(providerType);
      }
      this.logger.error(`Failed to get team members: ${error}`);
      throw error;
    }
  }

  /**
   * Get AI-powered assignee suggestions for a task.
   * Combines Linear team members, Neo4j graph context, and AI reasoning.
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
      this.getTeamMembers(
        organizationId,
        task.providerType as TaskProviderType,
      ).catch((error) => {
        // Re-throw auth/expiry errors so the client sees them
        if (
          error instanceof BadRequestException ||
          this.isLinearAuthError(error)
        )
          throw error;
        this.logger.error(
          `Failed to get team members for auto-assign: ${error}`,
        );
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
