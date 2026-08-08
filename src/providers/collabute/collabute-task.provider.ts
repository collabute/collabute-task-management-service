import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createId } from '@paralleldrive/cuid2';
import { and, desc, eq, ilike, or, sql } from 'drizzle-orm';
import { DrizzleService } from '../../database';
import { externalTasks } from '../../database/schema/external-tasks';
import { members, users } from '../../database/schema/references';
import {
  TaskProvider,
  TaskProviderType,
  NormalizedTask,
  NormalizedTaskStatus,
  NormalizedTaskPriority,
  CreateTaskInput,
  UpdateTaskInput,
  ListTasksOptions,
  SearchOptions,
  PaginatedResult,
  ProviderUser,
  ProviderProject,
  WebhookEvent,
  ProviderConnectionConfig,
} from '../types';

const DEFAULT_STATUS: NormalizedTaskStatus = 'TODO';
const DEFAULT_PRIORITY: NormalizedTaskPriority = 'MEDIUM';

@Injectable()
export class CollabuteTaskProvider implements TaskProvider {
  readonly providerType: TaskProviderType = 'COLLABUTE';
  private readonly logger = new Logger(CollabuteTaskProvider.name);
  private config!: ProviderConnectionConfig;

  constructor(private readonly drizzle: DrizzleService) {}

  async initialize(config: ProviderConnectionConfig): Promise<void> {
    this.config = config;
  }

  async createTask(input: CreateTaskInput): Promise<NormalizedTask> {
    const assigneeUserId = input.assigneeUserId ?? input.assigneeExternalId ?? null;
    const assignee = await this.resolveAssignee(assigneeUserId);
    const now = new Date();

    return this.drizzle.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`collabute-task-key:${this.config.organizationId}`}))`,
      );

      const externalKey = await this.nextTaskKeyInTransaction(tx);
      const externalId = createId();

      const [row] = await tx
        .insert(externalTasks)
        .values({
          providerType: 'COLLABUTE',
          connectionId: this.config.connectionId,
          externalId,
          externalKey,
          externalUrl: `collabute://tasks/${externalId}`,
          title: input.title,
          description: input.description ?? null,
          status: DEFAULT_STATUS,
          priority: input.priority ?? DEFAULT_PRIORITY,
          assigneeUserId: assignee.userId,
          assigneeExternalId: assignee.userId,
          assigneeName: assignee.name,
          assigneeAvatarUrl: assignee.image,
          dueDate: input.dueDate ?? null,
          providerMetadata: { source: 'collabute-native' },
          syncDirection: 'outbound',
          lastSyncedAt: now,
          externalCreatedAt: now,
          externalUpdatedAt: now,
          organizationId: this.config.organizationId,
        })
        .returning();

      if (!row) {
        throw new Error('Failed to create Collabute task');
      }

      return this.toNormalizedTask(row);
    });
  }

  async updateTask(externalId: string, updates: UpdateTaskInput): Promise<NormalizedTask> {
    const existing = await this.getTask(externalId);
    if (!existing) {
      throw new NotFoundException(`Collabute task ${externalId} not found`);
    }

    const assigneeUserId =
      updates.assigneeExternalId !== undefined
        ? updates.assigneeExternalId
        : existing.assigneeUserId;
    const assignee = assigneeUserId
      ? await this.resolveAssignee(assigneeUserId)
      : { userId: null, name: null, image: null };

    const now = new Date();
    const next: NormalizedTask = {
      ...existing,
      title: updates.title ?? existing.title,
      description:
        updates.description !== undefined ? updates.description : existing.description,
      status: updates.status ?? existing.status,
      priority: updates.priority ?? existing.priority,
      assigneeUserId: assignee.userId,
      assigneeExternalId: assignee.userId,
      assigneeName: assignee.name,
      assigneeAvatarUrl: assignee.image,
      dueDate: updates.dueDate !== undefined ? updates.dueDate : existing.dueDate,
      externalUpdatedAt: now,
      lastSyncedAt: now,
    };

    await this.drizzle.db
      .update(externalTasks)
      .set({
        title: next.title,
        description: next.description,
        status: next.status,
        priority: next.priority,
        assigneeUserId: next.assigneeUserId,
        assigneeExternalId: next.assigneeExternalId,
        assigneeName: next.assigneeName,
        assigneeAvatarUrl: next.assigneeAvatarUrl,
        dueDate: next.dueDate,
        lastSyncedAt: now,
        externalUpdatedAt: now,
      })
      .where(
        and(
          eq(externalTasks.organizationId, this.config.organizationId),
          eq(externalTasks.connectionId, this.config.connectionId),
          eq(externalTasks.externalId, externalId),
        ),
      );

    return next;
  }

  async deleteTask(externalId: string): Promise<void> {
    await this.drizzle.db
      .update(externalTasks)
      .set({ status: 'CANCELLED' })
      .where(
        and(
          eq(externalTasks.organizationId, this.config.organizationId),
          eq(externalTasks.connectionId, this.config.connectionId),
          eq(externalTasks.externalId, externalId),
        ),
      );
  }

  async getTask(externalId: string): Promise<NormalizedTask | null> {
    const [row] = await this.drizzle.db
      .select()
      .from(externalTasks)
      .where(
        and(
          eq(externalTasks.organizationId, this.config.organizationId),
          eq(externalTasks.connectionId, this.config.connectionId),
          eq(externalTasks.externalId, externalId),
        ),
      )
      .limit(1);

    return row ? this.toNormalizedTask(row) : null;
  }

  async listTasks(options: ListTasksOptions): Promise<PaginatedResult<NormalizedTask>> {
    const limit = Math.min(options.limit ?? 50, 100);
    const conditions = [
      eq(externalTasks.organizationId, this.config.organizationId),
      eq(externalTasks.connectionId, this.config.connectionId),
      eq(externalTasks.providerType, 'COLLABUTE'),
    ];

    if (options.statuses?.length) {
      conditions.push(
        sql`${externalTasks.status} IN (${sql.join(
          options.statuses.map((status) => sql`${status}`),
          sql`, `,
        )})`,
      );
    }

    if (options.assigneeExternalId) {
      conditions.push(eq(externalTasks.assigneeExternalId, options.assigneeExternalId));
    }

    const rows = await this.drizzle.db
      .select()
      .from(externalTasks)
      .where(and(...conditions))
      .orderBy(desc(externalTasks.externalUpdatedAt))
      .limit(limit);

    return {
      items: rows.map((row) => this.toNormalizedTask(row)),
      hasMore: rows.length === limit,
    };
  }

  async searchTasks(query: string, options?: SearchOptions): Promise<NormalizedTask[]> {
    const limit = Math.min(options?.limit ?? 20, 50);
    const pattern = `%${query.trim()}%`;

    const rows = await this.drizzle.db
      .select()
      .from(externalTasks)
      .where(
        and(
          eq(externalTasks.organizationId, this.config.organizationId),
          eq(externalTasks.connectionId, this.config.connectionId),
          eq(externalTasks.providerType, 'COLLABUTE'),
          or(ilike(externalTasks.title, pattern), ilike(externalTasks.description, pattern)),
        ),
      )
      .orderBy(desc(externalTasks.externalUpdatedAt))
      .limit(limit);

    return rows.map((row) => this.toNormalizedTask(row));
  }

  async getTasksSince(since: Date, _projectId?: string): Promise<NormalizedTask[]> {
    const rows = await this.drizzle.db
      .select()
      .from(externalTasks)
      .where(
        and(
          eq(externalTasks.organizationId, this.config.organizationId),
          eq(externalTasks.connectionId, this.config.connectionId),
          eq(externalTasks.providerType, 'COLLABUTE'),
          sql`${externalTasks.externalUpdatedAt} >= ${since}`,
        ),
      )
      .orderBy(desc(externalTasks.externalUpdatedAt));

    return rows.map((row) => this.toNormalizedTask(row));
  }

  async getUsers(_projectId?: string): Promise<ProviderUser[]> {
    const rows = await this.drizzle.db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        image: users.image,
      })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .where(eq(members.organizationId, this.config.organizationId));

    return rows.map((row) => ({
      externalId: row.id,
      email: row.email,
      displayName: row.name?.trim() || row.email,
      avatarUrl: row.image ?? undefined,
      active: true,
    }));
  }

  async getProjects(): Promise<ProviderProject[]> {
    return [];
  }

  verifyWebhookSignature(): boolean {
    return false;
  }

  parseWebhookPayload(): WebhookEvent {
    throw new Error('Collabute native tasks do not support webhooks');
  }

  mapStatusToProvider(status: NormalizedTaskStatus): string {
    return status;
  }

  mapStatusFromProvider(providerStatus: string): NormalizedTaskStatus {
    return providerStatus as NormalizedTaskStatus;
  }

  mapPriorityToProvider(priority: NormalizedTaskPriority): string {
    return priority;
  }

  mapPriorityFromProvider(providerPriority: number | string): NormalizedTaskPriority {
    return String(providerPriority) as NormalizedTaskPriority;
  }

  private async nextTaskKeyInTransaction(
    tx: Pick<DrizzleService['db'], 'select'>,
  ): Promise<string> {
    const [latest] = await tx
      .select({ externalKey: externalTasks.externalKey })
      .from(externalTasks)
      .where(
        and(
          eq(externalTasks.organizationId, this.config.organizationId),
          eq(externalTasks.providerType, 'COLLABUTE'),
        ),
      )
      .orderBy(desc(externalTasks.createdAt))
      .limit(1);

    const match = latest?.externalKey?.match(/^COL-(\d+)$/i);
    const nextNumber = match ? Number.parseInt(match[1], 10) + 1 : 1;
    return `COL-${nextNumber}`;
  }

  private async resolveAssignee(
    userId: string | null | undefined,
  ): Promise<{ userId: string | null; name: string | null; image: string | null }> {
    if (!userId) {
      return { userId: null, name: null, image: null };
    }

    const [member] = await this.drizzle.db
      .select({ id: users.id, name: users.name, image: users.image })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!member) {
      this.logger.warn(`Assignee user ${userId} not found for Collabute task`);
      return { userId: null, name: null, image: null };
    }

    return { userId: member.id, name: member.name ?? null, image: member.image ?? null };
  }

  private toNormalizedTask(row: typeof externalTasks.$inferSelect): NormalizedTask {
    return {
      id: row.id,
      externalId: row.externalId,
      externalKey: row.externalKey,
      externalUrl: row.externalUrl,
      title: row.title,
      description: row.description,
      status: row.status,
      priority: row.priority,
      assigneeUserId: row.assigneeUserId,
      assigneeExternalId: row.assigneeExternalId,
      assigneeName: row.assigneeName,
      assigneeAvatarUrl: row.assigneeAvatarUrl,
      reporterExternalId: row.reporterExternalId,
      dueDate: row.dueDate,
      projectId: row.projectId ?? undefined,
      projectName: row.projectName ?? undefined,
      providerMetadata: (row.providerMetadata as Record<string, unknown>) ?? {},
      externalCreatedAt: row.externalCreatedAt ?? row.createdAt,
      externalUpdatedAt: row.externalUpdatedAt ?? row.updatedAt,
      lastSyncedAt: row.lastSyncedAt,
      syncDirection: row.syncDirection,
    };
  }
}
