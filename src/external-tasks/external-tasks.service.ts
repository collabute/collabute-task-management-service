import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { eq, and, desc } from 'drizzle-orm';
import { DrizzleService } from '../database';
import {
  externalTasks,
  taskProviderConnections,
  providerUserMappings,
  type ExternalTask,
  type TaskProviderConnection,
} from '../database/schema';
import { TaskProviderFactoryService } from '../providers';
import { TokenEncryptionService } from '../common';
import type {
  NormalizedTask,
  TaskProviderType,
  ProviderConnectionConfig,
  ListTasksOptions,
  NormalizedTaskStatus,
} from '../providers/types';

export interface SyncResult {
  created: number;
  updated: number;
  deleted: number;
  errors: string[];
}

@Injectable()
export class ExternalTasksService {
  private readonly logger = new Logger(ExternalTasksService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly providerFactory: TaskProviderFactoryService,
    private readonly tokenEncryption: TokenEncryptionService,
  ) {}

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

    const tasks = await this.drizzle.db
      .select()
      .from(externalTasks)
      .where(and(...conditions))
      .orderBy(desc(externalTasks.externalUpdatedAt))
      .limit(options?.limit ?? 50)
      .offset(options?.offset ?? 0);

    return { tasks, total: tasks.length };
  }

  /**
   * Get a single external task by ID
   */
  async getTask(taskId: string): Promise<ExternalTask | null> {
    const [task] = await this.drizzle.db
      .select()
      .from(externalTasks)
      .where(eq(externalTasks.id, taskId))
      .limit(1);

    return task ?? null;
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

    const decryptedToken = this.tokenEncryption.decrypt(connection.accessToken);
    const config: ProviderConnectionConfig = {
      organizationId,
      connectionId: connection.id,
      accessToken: decryptedToken,
      refreshToken: connection.refreshToken ? this.tokenEncryption.decrypt(connection.refreshToken) : undefined,
      tokenExpiresAt: connection.tokenExpiresAt ?? undefined,
    };

    const provider = await this.providerFactory.getProvider(providerType, config);

    const result: SyncResult = { created: 0, updated: 0, deleted: 0, errors: [] };

    try {
      // Determine sync strategy
      const since = options?.fullSync ? undefined : connection.lastFullSyncAt;

      let tasks: NormalizedTask[];
      if (since) {
        tasks = await provider.getTasksSince(since, options?.projectId);
      } else {
        const listOptions: ListTasksOptions = {
          projectId: options?.projectId ?? connection.defaultProjectId ?? undefined,
          limit: 100,
        };
        const response = await provider.listTasks(listOptions);
        tasks = response.items;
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
      priority?: string;
      assigneeExternalId?: string;
      dueDate?: Date;
      projectId?: string;
    },
  ): Promise<ExternalTask> {
    const connection = await this.getConnection(organizationId, providerType);
    if (!connection) {
      throw new NotFoundException(`No ${providerType} connection found`);
    }

    const decryptedToken = this.tokenEncryption.decrypt(connection.accessToken);
    const config: ProviderConnectionConfig = {
      organizationId,
      connectionId: connection.id,
      accessToken: decryptedToken,
    };

    const provider = await this.providerFactory.getProvider(providerType, config);

    const projectId = input.projectId ?? connection.defaultProjectId;
    if (!projectId) {
      throw new Error('No project/team ID specified');
    }

    const created = await provider.createTask({
      title: input.title,
      description: input.description,
      priority: input.priority as any,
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
   * Update a task in the external provider
   */
  async updateInProvider(
    taskId: string,
    updates: {
      title?: string;
      description?: string;
      status?: NormalizedTaskStatus;
      priority?: string;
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

    const decryptedToken = this.tokenEncryption.decrypt(connection.accessToken);
    const config: ProviderConnectionConfig = {
      organizationId: task.organizationId,
      connectionId: connection.id,
      accessToken: decryptedToken,
    };

    const provider = await this.providerFactory.getProvider(
      task.providerType,
      config,
    );

    const updated = await provider.updateTask(task.externalId, {
      title: updates.title,
      description: updates.description,
      status: updates.status,
      priority: updates.priority as any,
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
        dueDate: updated.dueDate,
        externalUpdatedAt: updated.externalUpdatedAt,
        lastSyncedAt: new Date(),
        syncVersion: task.syncVersion + 1,
      })
      .where(eq(externalTasks.id, taskId))
      .returning();

    return result;
  }
}
