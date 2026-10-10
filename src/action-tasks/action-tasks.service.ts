import { Injectable, Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DrizzleService } from '../database/drizzle.service';
import { externalTasks, type ExternalTask } from '../database/schema';
import { ExternalTasksService } from '../external-tasks/external-tasks.service';
import { TaskDestinationService } from '../task-destination';
import { AssigneeResolverService } from '../suggestions/assignee-resolver.service';
import { LinearTeamRosterLoader } from '../suggestions/linear-team-roster.loader';
import type { TaskProviderType } from '../providers/types';

const CONFIDENT_MATCHES = new Set(['exact_name', 'partial_name', 'email']);

export interface CreateActionTaskInput {
  actionId: string;
  meetingId: string;
  title: string;
  description?: string;
  providerType?: TaskProviderType;
  assigneeExternalId?: string;
  /** "Sara", "Sara Chen": matched to the provider's people when no id is given. */
  assigneeName?: string;
  dueDate?: Date;
  sourceSegmentId?: string;
  sourceStartTime?: number;
}

export type CreateActionTaskResult =
  | {
      success: true;
      /** external_tasks.id; missing only if caching failed after the provider call. */
      internalTaskId?: string;
      externalTaskId: string;
      externalTaskKey: string;
      externalTaskUrl: string;
    }
  | { success: false; error: string };

/**
 * Files a ticket for a smart action detected in a meeting ("Sara, can you own
 * the redirect fix?"). Uses the same provider choice as approving a follow-up,
 * and records the meeting moment on the ticket for the meeting trail.
 */
@Injectable()
export class ActionTasksService {
  private readonly logger = new Logger(ActionTasksService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly externalTasks: ExternalTasksService,
    private readonly taskDestination: TaskDestinationService,
    private readonly assigneeResolver: AssigneeResolverService,
    private readonly rosterLoader: LinearTeamRosterLoader,
  ) {}

  async create(
    organizationId: string,
    input: CreateActionTaskInput,
  ): Promise<CreateActionTaskResult> {
    // One ticket per action: a retry returns the ticket already filed.
    const existing = await this.findByAction(organizationId, input.actionId);
    if (existing) return toResult(existing);

    const providerType = await this.taskDestination.resolveExecutionProvider(
      organizationId,
      input.providerType,
    );
    const resolved = await this.externalTasks.getProviderForSuggestion(
      organizationId,
      providerType,
      null,
    );
    if (!resolved) {
      return {
        success: false,
        error: `No ${providerType} connection found. Connect your ${providerType} workspace in Settings.`,
      };
    }

    const { provider, connection } = resolved;
    const isCollabute = providerType === 'COLLABUTE';
    const projectId = isCollabute ? undefined : (connection.defaultProjectId ?? undefined);
    if (!isCollabute && !projectId) {
      return {
        success: false,
        error: `No default ${providerType === 'JIRA' ? 'project' : 'team'} is set for ${providerType}. Choose one in Settings.`,
      };
    }

    const assigneeExternalId = isCollabute
      ? undefined
      : (input.assigneeExternalId ??
        (await this.matchAssignee(organizationId, providerType, input)));

    const created = await provider.createTask({
      title: input.title,
      description: input.description,
      assigneeExternalId,
      dueDate: input.dueDate,
      projectId,
    });
    this.logger.log(`Created ${created.externalKey} from meeting action ${input.actionId}`);

    try {
      const cached = await this.externalTasks.cacheProviderTask(
        organizationId,
        connection,
        created,
        {
          meetingId: input.meetingId,
          actionId: input.actionId,
          segmentId: input.sourceSegmentId,
          startTime: input.sourceStartTime,
        },
      );
      return toResult(cached);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      // Another dispatch of the same action won the race (the unique index
      // on source_action_id). Return its ticket; ours is a stray duplicate.
      const winner = await this.findByAction(organizationId, input.actionId).catch(() => undefined);
      if (winner) {
        this.logger.warn(
          `Action ${input.actionId} already has ${winner.externalKey}; ${created.externalKey} is a duplicate to close`,
        );
        return toResult(winner);
      }

      // The ticket exists in the provider; report it rather than inviting a
      // retry that would file a duplicate. The next sync caches it.
      this.logger.error(`Ticket ${created.externalKey} created but not cached: ${message}`);
      return {
        success: true,
        externalTaskId: created.externalId,
        externalTaskKey: created.externalKey,
        externalTaskUrl: created.externalUrl,
      };
    }
  }

  /**
   * Matches a spoken name to a Linear teammate. Only confident matches (exact
   * name or email, or a first name only one teammate has) are used; otherwise
   * the ticket is filed unassigned rather than given to the wrong person.
   */
  private async matchAssignee(
    organizationId: string,
    providerType: TaskProviderType,
    input: CreateActionTaskInput,
  ): Promise<string | undefined> {
    const name = input.assigneeName?.trim();
    if (!name || providerType !== 'LINEAR') return undefined;

    try {
      const roster = await this.rosterLoader.loadDefaultTeamRoster(organizationId);
      const match = this.assigneeResolver.resolveAssignee(name, { linearTeamMembers: roster });
      if (!match || !CONFIDENT_MATCHES.has(match.matchReason)) return undefined;
      return match.linearUserId;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Could not match assignee "${name}" for action ${input.actionId}: ${message}`,
      );
      return undefined;
    }
  }

  private async findByAction(organizationId: string, actionId: string) {
    const [task] = await this.drizzle.db
      .select()
      .from(externalTasks)
      .where(
        and(
          eq(externalTasks.organizationId, organizationId),
          eq(externalTasks.sourceActionId, actionId),
        ),
      )
      .limit(1);
    return task;
  }
}

function toResult(task: ExternalTask): CreateActionTaskResult {
  return {
    success: true,
    internalTaskId: task.id,
    externalTaskId: task.externalId,
    externalTaskKey: task.externalKey,
    externalTaskUrl: task.externalUrl,
  };
}
