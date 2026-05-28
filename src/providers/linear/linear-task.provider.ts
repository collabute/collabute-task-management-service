import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { createHmac } from 'crypto';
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
  WebhookEventType,
  ProviderConnectionConfig,
} from '../types';
import {
  mapStatusFromLinear,
  mapStatusToLinear,
  mapPriorityFromLinear,
  mapPriorityToLinear,
} from './linear-status-mapper';

interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description?: string;
  url: string;
  priority: number;
  state: { id: string; name: string };
  team?: { id: string; name: string };
  assignee?: { id: string; name: string; email: string; avatarUrl?: string };
  dueDate?: string;
  createdAt: string;
  updatedAt: string;
}

interface LinearTeam {
  id: string;
  name: string;
  key: string;
}

interface LinearUser {
  id: string;
  name: string;
  email: string;
  displayName?: string;
  avatarUrl?: string;
  active: boolean;
}

interface LinearWorkflowState {
  id: string;
  name: string;
  type?: string;
}

interface LinearGraphQLError {
  message: string;
  extensions?: { code?: string; [key: string]: unknown };
}

const LINEAR_STATE_TYPES_BY_STATUS: Record<NormalizedTaskStatus, string[]> = {
  BACKLOG: ['backlog', 'triage'],
  TODO: ['unstarted'],
  IN_PROGRESS: ['started'],
  IN_REVIEW: [],
  DONE: ['completed'],
  CANCELLED: ['canceled'],
};

@Injectable()
export class LinearTaskProvider implements TaskProvider {
  private readonly logger = new Logger(LinearTaskProvider.name);
  private readonly apiUrl = 'https://api.linear.app/graphql';

  readonly providerType: TaskProviderType = 'LINEAR';

  private config: ProviderConnectionConfig | null = null;

  async initialize(config: ProviderConnectionConfig): Promise<void> {
    this.config = config;
  }

  private getAccessToken(): string {
    if (!this.config) {
      throw new Error('LinearTaskProvider not initialized');
    }
    const token = this.config.accessToken;
    // Log first 10 chars to verify token format (should start with lin_api_ or similar)
    this.logger.debug(`Using token starting with: ${token.substring(0, 10)}...`);
    return token;
  }

  private async executeQuery<T>(
    query: string,
    variables?: Record<string, unknown>,
    operationName = 'LinearGraphQL',
  ): Promise<T> {
    const response = await fetch(this.apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.getAccessToken()}`,
      },
      body: JSON.stringify({ query, variables }),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      this.logger.error(
        `Linear API request failed operation=${operationName} status=${response.status} variables=${JSON.stringify(
          this.summarizeVariables(variables),
        )} body=${this.truncate(errorBody)}`,
      );
      if (response.status === 401) {
        throw new Error(
          'Linear access token is invalid or expired. Please reconnect your Linear workspace.',
        );
      }
      throw new BadRequestException({
        code: 'LINEAR_API_REQUEST_FAILED',
        message: `Linear API request failed (${response.status})`,
        details: {
          operation: operationName,
          responseStatus: response.status,
          responseBody: this.truncate(errorBody),
          variables: this.summarizeVariables(variables),
        },
      });
    }

    const result = (await response.json()) as {
      data?: T;
      errors?: LinearGraphQLError[];
    };

    if (result.errors?.length) {
      const messages = result.errors.map((e) => e.message);
      const joined = messages.join(', ');
      if (this.isAuthError(messages)) {
        throw new Error(`Linear API error: ${joined}`);
      }

      const code = this.getLinearErrorCode(messages);
      const details = {
        operation: operationName,
        linearErrors: messages,
        variables: this.summarizeVariables(variables),
      };

      this.logger.warn(
        `Linear GraphQL rejected request operation=${operationName} code=${code} errors=${JSON.stringify(
          messages,
        )} variables=${JSON.stringify(details.variables)}`,
      );

      throw new BadRequestException({
        code,
        message: `Linear rejected the request: ${joined}`,
        details,
      });
    }

    if (!result.data) {
      throw new Error('No data returned from Linear API');
    }

    return result.data;
  }

  private isAuthError(messages: string[]): boolean {
    return messages.some((message) => {
      const lower = message.toLowerCase();
      return (
        lower.includes('unauthorized') ||
        lower.includes('authentication') ||
        lower.includes('not authenticated')
      );
    });
  }

  private getLinearErrorCode(messages: string[]): string {
    const joined = messages.join(' ').toLowerCase();
    if (joined.includes('argument validation')) {
      return 'LINEAR_API_ARGUMENT_VALIDATION_FAILED';
    }
    if (joined.includes('not found')) {
      return 'LINEAR_API_REFERENCE_NOT_FOUND';
    }
    return 'LINEAR_API_GRAPHQL_FAILED';
  }

  private summarizeVariables(variables?: Record<string, unknown>): Record<string, unknown> {
    const input = variables?.input;
    const summary: Record<string, unknown> = {};

    if (input && typeof input === 'object' && !Array.isArray(input)) {
      const fields = input as Record<string, unknown>;
      summary.input = {
        teamId: typeof fields.teamId === 'string' ? fields.teamId : undefined,
        hasTitle: typeof fields.title === 'string' && fields.title.trim().length > 0,
        titleLength: typeof fields.title === 'string' ? fields.title.length : undefined,
        hasDescription: typeof fields.description === 'string' && fields.description.length > 0,
        priority: fields.priority,
        dueDate: fields.dueDate,
        hasAssigneeId: typeof fields.assigneeId === 'string' && fields.assigneeId.length > 0,
        hasStateId: typeof fields.stateId === 'string' && fields.stateId.length > 0,
      };
    }

    if (typeof variables?.id === 'string') {
      summary.id = variables.id;
    }

    if (Object.keys(summary).length === 0) {
      summary.keys = Object.keys(variables ?? {});
    }

    return summary;
  }

  private truncate(value: string, maxLength = 500): string {
    return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
  }

  private toNormalizedTask(issue: LinearIssue): NormalizedTask {
    return {
      id: '', // Set by caller when caching
      externalId: issue.id,
      externalKey: issue.identifier,
      externalUrl: issue.url,
      title: issue.title,
      description: issue.description ?? null,
      status: mapStatusFromLinear(issue.state.name),
      priority: mapPriorityFromLinear(issue.priority),
      assigneeUserId: null, // Mapped by caller
      assigneeExternalId: issue.assignee?.id ?? null,
      assigneeName: issue.assignee?.name ?? null,
      assigneeAvatarUrl: issue.assignee?.avatarUrl ?? null,
      reporterExternalId: null,
      dueDate: issue.dueDate ? new Date(issue.dueDate) : null,
      projectId: issue.team?.id,
      projectName: issue.team?.name,
      providerMetadata: {
        stateId: issue.state.id,
        stateName: issue.state.name,
      },
      externalCreatedAt: new Date(issue.createdAt),
      externalUpdatedAt: new Date(issue.updatedAt),
      lastSyncedAt: new Date(),
      syncDirection: 'inbound',
    };
  }

  async createTask(input: CreateTaskInput): Promise<NormalizedTask> {
    const mutation = `
      mutation($input: IssueCreateInput!) {
        issueCreate(input: $input) {
          success
          issue {
            id identifier title description url priority
            state { id name }
            team { id name }
            assignee { id name email avatarUrl }
            dueDate createdAt updatedAt
          }
        }
      }
    `;

    const variables = {
      input: {
        teamId: input.projectId,
        title: input.title,
        ...(input.description && { description: input.description }),
        ...(input.assigneeExternalId && {
          assigneeId: input.assigneeExternalId,
        }),
        ...(input.priority && {
          priority: mapPriorityToLinear(input.priority),
        }),
        ...(input.dueDate && { dueDate: input.dueDate.toISOString() }),
      },
    };

    this.logger.log(
      `Linear issueCreate request ${JSON.stringify(this.summarizeVariables(variables))}`,
    );

    const data = await this.executeQuery<{
      issueCreate: { success: boolean; issue?: LinearIssue };
    }>(mutation, variables, 'issueCreate');

    if (!data.issueCreate.success || !data.issueCreate.issue) {
      throw new Error('Failed to create Linear issue');
    }

    this.logger.log(`Created Linear issue ${data.issueCreate.issue.identifier}`);
    return this.toNormalizedTask(data.issueCreate.issue);
  }

  private async resolveStateIdForStatus(
    externalId: string,
    status: NormalizedTaskStatus,
  ): Promise<string> {
    const query = `
      query($id: String!) {
        issue(id: $id) {
          team {
            states {
              nodes {
                id
                name
                type
              }
            }
          }
        }
      }
    `;

    const data = await this.executeQuery<{
      issue?: {
        team?: {
          states?: { nodes: LinearWorkflowState[] };
        };
      } | null;
    }>(query, { id: externalId }, 'issueWorkflowStates');

    const states = data.issue?.team?.states?.nodes ?? [];
    if (states.length === 0) {
      throw new BadRequestException({
        code: 'LINEAR_WORKFLOW_STATES_UNAVAILABLE',
        message: 'Unable to load Linear workflow states for this task.',
      });
    }

    const targetName = mapStatusToLinear(status).toLowerCase();
    const exactNameMatch = states.find((state) => state.name.toLowerCase() === targetName);
    if (exactNameMatch) return exactNameMatch.id;

    const targetTypes = LINEAR_STATE_TYPES_BY_STATUS[status];
    const typeMatch = states.find(
      (state) => state.type && targetTypes.includes(state.type.toLowerCase()),
    );
    if (typeMatch) return typeMatch.id;

    const normalizedNameMatch = states.find((state) => mapStatusFromLinear(state.name) === status);
    if (normalizedNameMatch) return normalizedNameMatch.id;

    throw new BadRequestException({
      code: 'LINEAR_STATUS_NOT_AVAILABLE',
      message: `Linear workflow does not have a state matching ${status}.`,
      details: {
        requestedStatus: status,
        availableStates: states.map((state) => state.name),
      },
    });
  }

  async updateTask(externalId: string, updates: UpdateTaskInput): Promise<NormalizedTask> {
    const mutation = `
      mutation($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) {
          success
          issue {
            id identifier title description url priority
            state { id name }
            team { id name }
            assignee { id name email avatarUrl }
            dueDate createdAt updatedAt
          }
        }
      }
    `;

    const input: Record<string, unknown> = {};
    if (updates.title !== undefined) input.title = updates.title;
    if (updates.description !== undefined) input.description = updates.description;
    if (updates.assigneeExternalId !== undefined) input.assigneeId = updates.assigneeExternalId;
    if (updates.priority !== undefined) input.priority = mapPriorityToLinear(updates.priority);
    if (updates.dueDate !== undefined) input.dueDate = updates.dueDate?.toISOString() ?? null;
    if (updates.status !== undefined) {
      input.stateId = await this.resolveStateIdForStatus(externalId, updates.status);
    }

    if (Object.keys(input).length === 0) {
      const task = await this.getTask(externalId);
      if (!task) {
        throw new BadRequestException('No Linear issue found to update');
      }
      return task;
    }

    this.logger.log(
      `Linear issueUpdate request ${JSON.stringify(this.summarizeVariables({ id: externalId, input }))}`,
    );

    const data = await this.executeQuery<{
      issueUpdate: { success: boolean; issue?: LinearIssue };
    }>(mutation, { id: externalId, input }, 'issueUpdate');

    if (!data.issueUpdate.success || !data.issueUpdate.issue) {
      throw new Error('Failed to update Linear issue');
    }

    this.logger.log(`Updated Linear issue ${data.issueUpdate.issue.identifier}`);
    return this.toNormalizedTask(data.issueUpdate.issue);
  }

  async deleteTask(externalId: string): Promise<void> {
    const mutation = `
      mutation($id: String!) {
        issueArchive(id: $id) {
          success
        }
      }
    `;

    const data = await this.executeQuery<{
      issueArchive: { success: boolean };
    }>(mutation, { id: externalId });

    if (!data.issueArchive.success) {
      throw new Error('Failed to archive Linear issue');
    }

    this.logger.log(`Archived Linear issue ${externalId}`);
  }

  async getTask(externalId: string): Promise<NormalizedTask | null> {
    const query = `
      query($id: String!) {
        issue(id: $id) {
          id identifier title description url priority
          state { id name }
          team { id name }
          assignee { id name email avatarUrl }
          dueDate createdAt updatedAt
        }
      }
    `;

    try {
      const data = await this.executeQuery<{ issue: LinearIssue }>(query, {
        id: externalId,
      });
      return this.toNormalizedTask(data.issue);
    } catch {
      return null;
    }
  }

  async listTasks(options: ListTasksOptions): Promise<PaginatedResult<NormalizedTask>> {
    const query = `
      query($teamId: ID, $first: Int, $after: String) {
        issues(
          filter: { team: { id: { eq: $teamId } } }
          first: $first
          after: $after
          orderBy: updatedAt
        ) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id identifier title description url priority
            state { id name }
            team { id name }
            assignee { id name email avatarUrl }
            dueDate createdAt updatedAt
          }
        }
      }
    `;

    const data = await this.executeQuery<{
      issues: {
        pageInfo: { hasNextPage: boolean; endCursor: string };
        nodes: LinearIssue[];
      };
    }>(query, {
      teamId: options.projectId,
      first: options.limit ?? 50,
      after: options.cursor,
    });

    const items = data.issues.nodes.map((issue) => this.toNormalizedTask(issue));

    // Filter by status if specified
    const filtered = options.statuses?.length
      ? items.filter((t) => options.statuses!.includes(t.status))
      : items;

    return {
      items: filtered,
      hasMore: data.issues.pageInfo.hasNextPage,
      cursor: data.issues.pageInfo.endCursor,
    };
  }

  async searchTasks(searchQuery: string, options?: SearchOptions): Promise<NormalizedTask[]> {
    const query = `
      query($query: String!, $first: Int) {
        issueSearch(query: $query, first: $first) {
          nodes {
            id identifier title description url priority
            state { id name }
            team { id name }
            assignee { id name email avatarUrl }
            dueDate createdAt updatedAt
          }
        }
      }
    `;

    const data = await this.executeQuery<{
      issueSearch: { nodes: LinearIssue[] };
    }>(query, {
      query: searchQuery,
      first: options?.limit ?? 20,
    });

    return data.issueSearch.nodes.map((issue) => this.toNormalizedTask(issue));
  }

  async getTasksSince(since: Date, projectId?: string): Promise<NormalizedTask[]> {
    const query = `
      query($teamId: ID, $since: DateTimeOrDuration!) {
        issues(
          filter: {
            team: { id: { eq: $teamId } }
            updatedAt: { gte: $since }
          }
          first: 100
          orderBy: updatedAt
        ) {
          nodes {
            id identifier title description url priority
            state { id name }
            team { id name }
            assignee { id name email avatarUrl }
            dueDate createdAt updatedAt
          }
        }
      }
    `;

    const data = await this.executeQuery<{
      issues: { nodes: LinearIssue[] };
    }>(query, {
      teamId: projectId,
      since: since.toISOString(),
    });

    return data.issues.nodes.map((issue) => this.toNormalizedTask(issue));
  }

  async getUsers(projectId?: string): Promise<ProviderUser[]> {
    const query = projectId
      ? `
        query($teamId: String!) {
          team(id: $teamId) {
            members { nodes { id name email displayName avatarUrl active } }
          }
        }
      `
      : `
        query {
          users { nodes { id name email displayName avatarUrl active } }
        }
      `;

    const data = await this.executeQuery<{
      team?: { members: { nodes: LinearUser[] } };
      users?: { nodes: LinearUser[] };
    }>(query, projectId ? { teamId: projectId } : undefined);

    const users = data.team?.members.nodes ?? data.users?.nodes ?? [];

    return users.map((user) => ({
      externalId: user.id,
      email: user.email,
      displayName: user.displayName ?? user.name,
      avatarUrl: user.avatarUrl,
      active: user.active,
    }));
  }

  async getProjects(): Promise<ProviderProject[]> {
    const query = `
      query {
        teams { nodes { id name key } }
      }
    `;

    const data = await this.executeQuery<{
      teams: { nodes: LinearTeam[] };
    }>(query);

    return data.teams.nodes.map((team) => ({
      externalId: team.id,
      name: team.name,
      key: team.key,
    }));
  }

  verifyWebhookSignature(payload: string, signature: string): boolean {
    if (!this.config?.webhookSecret) {
      this.logger.warn('No webhook secret configured');
      return false;
    }

    const hmac = createHmac('sha256', this.config.webhookSecret);
    hmac.update(payload);
    const expectedSignature = hmac.digest('hex');

    return signature === expectedSignature;
  }

  parseWebhookPayload(payload: unknown): WebhookEvent {
    const data = payload as Record<string, unknown>;
    const action = data.action as string;
    const type = data.type as string;

    let eventType: WebhookEventType;
    if (type === 'Issue') {
      switch (action) {
        case 'create':
          eventType = 'issue.created';
          break;
        case 'update':
          eventType = 'issue.updated';
          break;
        case 'remove':
          eventType = 'issue.deleted';
          break;
        default:
          eventType = 'issue.updated';
      }
    } else if (type === 'Comment') {
      eventType = action === 'create' ? 'comment.created' : 'comment.updated';
    } else {
      eventType = 'issue.updated';
    }

    const issueData = data.data as Record<string, unknown>;

    return {
      type: eventType,
      externalId: issueData.id as string,
      externalKey: issueData.identifier as string | undefined,
      data: issueData,
      timestamp: new Date(data.createdAt as string),
    };
  }

  mapStatusToProvider(status: NormalizedTaskStatus): string {
    return mapStatusToLinear(status);
  }

  mapStatusFromProvider(providerStatus: string): NormalizedTaskStatus {
    return mapStatusFromLinear(providerStatus);
  }

  mapPriorityToProvider(priority: NormalizedTaskPriority): number {
    return mapPriorityToLinear(priority);
  }

  mapPriorityFromProvider(providerPriority: number | string): NormalizedTaskPriority {
    const numPriority =
      typeof providerPriority === 'string' ? parseInt(providerPriority, 10) : providerPriority;
    return mapPriorityFromLinear(numPriority);
  }
}
