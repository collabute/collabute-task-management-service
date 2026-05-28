import { Injectable, Logger } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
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
  mapStatusFromJira,
  mapStatusToJira,
  mapPriorityFromJira,
  mapPriorityToJira,
} from './jira-status-mapper';

interface JiraIssue {
  id: string;
  key: string;
  self: string;
  fields: {
    summary: string;
    description?: string | null;
    status: {
      id: string;
      name: string;
      statusCategory: { key: string };
    };
    priority?: {
      id: string;
      name: string;
    };
    assignee?: {
      accountId: string;
      displayName: string;
      emailAddress?: string;
      avatarUrls?: { '48x48'?: string };
    } | null;
    reporter?: {
      accountId: string;
    } | null;
    duedate?: string | null;
    created: string;
    updated: string;
    issuetype?: {
      id: string;
      name: string;
      subtask: boolean;
    };
    project?: {
      id: string;
      key: string;
      name: string;
    };
  };
}

interface JiraProject {
  id: string;
  key: string;
  name: string;
  avatarUrls?: { '48x48'?: string };
}

interface JiraUser {
  accountId: string;
  emailAddress?: string;
  displayName: string;
  avatarUrls?: { '48x48'?: string };
  active: boolean;
}

interface JiraSearchResponse {
  issues: JiraIssue[];
  total: number;
  maxResults: number;
  nextPageToken?: string;
  isLast?: boolean;
}

interface JiraError {
  errorMessages?: string[];
  errors?: Record<string, string>;
}

@Injectable()
export class JiraTaskProvider implements TaskProvider {
  private readonly logger = new Logger(JiraTaskProvider.name);

  readonly providerType: TaskProviderType = 'JIRA';

  private config: ProviderConnectionConfig | null = null;
  private cloudId: string | null = null;

  async initialize(config: ProviderConnectionConfig): Promise<void> {
    this.config = config;
    // cloudId is stored in providerMetadata or extracted from connection
    // The accessible-resources call during OAuth sets providerWorkspaceId = cloudId
  }

  setCloudId(cloudId: string): void {
    this.cloudId = cloudId;
  }

  private getBaseUrl(): string {
    if (!this.cloudId) {
      throw new Error('Jira cloudId not set. Call setCloudId() after initialize().');
    }
    return `https://api.atlassian.com/ex/jira/${this.cloudId}/rest/api/3`;
  }

  private getAccessToken(): string {
    if (!this.config) {
      throw new Error('JiraTaskProvider not initialized');
    }
    return this.config.accessToken;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const url = `${this.getBaseUrl()}${path}`;

    const response = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.getAccessToken()}`,
        Accept: 'application/json',
      },
      ...(body && { body: JSON.stringify(body) }),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      this.logger.error(`Jira API ${method} ${path} failed: ${response.status} - ${errorBody}`);

      if (response.status === 401) {
        throw new Error(
          'Jira access token is invalid or expired. Please reconnect your Jira workspace.',
        );
      }

      let errorMessage = `Jira API request failed: ${response.status}`;
      try {
        const jiraError = JSON.parse(errorBody) as JiraError;
        if (jiraError.errorMessages?.length) {
          errorMessage = jiraError.errorMessages.join(', ');
        }
      } catch {
        // Use default error message
      }

      throw new Error(errorMessage);
    }

    // Some Jira endpoints return 204 No Content
    if (response.status === 204) {
      return undefined as T;
    }

    return (await response.json()) as T;
  }

  /** Site URL set during initialization for building browse links */
  private siteUrl: string | null = null;

  setSiteUrl(url: string): void {
    this.siteUrl = url;
  }

  private toNormalizedTask(issue: JiraIssue): NormalizedTask {
    const { fields } = issue;

    // Build user-facing URL. Prefer stored siteUrl, extract from issue.self as fallback.
    let browseUrl = '';
    if (this.siteUrl) {
      browseUrl = `${this.siteUrl}/browse/${issue.key}`;
    } else if (issue.self) {
      // self: https://{site}.atlassian.net/rest/api/3/issue/...
      const match = issue.self.match(/^(https?:\/\/[^/]+)/);
      browseUrl = match ? `${match[1]}/browse/${issue.key}` : '';
    }

    return {
      id: '', // Set by caller when caching
      externalId: issue.id,
      externalKey: issue.key,
      externalUrl: browseUrl,
      title: fields.summary,
      description: typeof fields.description === 'string' ? fields.description : null,
      status: mapStatusFromJira(
        fields.status.name,
        fields.status.statusCategory.key,
      ),
      priority: fields.priority
        ? mapPriorityFromJira(fields.priority.name)
        : 'NONE',
      assigneeUserId: null, // Mapped by caller
      assigneeExternalId: fields.assignee?.accountId ?? null,
      assigneeName: fields.assignee?.displayName ?? null,
      assigneeAvatarUrl: fields.assignee?.avatarUrls?.['48x48'] ?? null,
      reporterExternalId: fields.reporter?.accountId ?? null,
      dueDate: fields.duedate ? new Date(fields.duedate) : null,
      projectId: fields.project?.id,
      projectName: fields.project?.name ?? fields.project?.key,
      providerMetadata: {
        statusId: fields.status.id,
        statusName: fields.status.name,
        statusCategoryKey: fields.status.statusCategory.key,
        issueTypeId: fields.issuetype?.id,
        issueTypeName: fields.issuetype?.name,
        isSubtask: fields.issuetype?.subtask ?? false,
      },
      externalCreatedAt: new Date(fields.created),
      externalUpdatedAt: new Date(fields.updated),
      lastSyncedAt: new Date(),
      syncDirection: 'inbound',
    };
  }

  async createTask(input: CreateTaskInput): Promise<NormalizedTask> {
    if (!input.projectId) {
      throw new Error('projectId (Jira project ID) is required to create a Jira issue');
    }

    const fields: Record<string, unknown> = {
      project: { id: input.projectId },
      summary: input.title,
      issuetype: { name: 'Task' },
    };

    if (input.description) {
      // Jira v3 uses Atlassian Document Format (ADF) for description
      fields.description = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: input.description }],
          },
        ],
      };
    }

    if (input.assigneeExternalId) {
      fields.assignee = { accountId: input.assigneeExternalId };
    }

    if (input.priority) {
      fields.priority = { name: mapPriorityToJira(input.priority) };
    }

    if (input.dueDate) {
      fields.duedate = input.dueDate.toISOString().split('T')[0];
    }

    const data = await this.request<{ id: string; key: string; self: string }>(
      'POST',
      '/issue',
      { fields },
    );

    this.logger.log(`Created Jira issue ${data.key}`);

    // Fetch the full issue to return normalized data
    const issue = await this.request<JiraIssue>(
      'GET',
      `/issue/${data.id}?fields=summary,description,status,priority,assignee,reporter,duedate,created,updated,issuetype`,
    );

    return this.toNormalizedTask(issue);
  }

  async updateTask(externalId: string, updates: UpdateTaskInput): Promise<NormalizedTask> {
    const fields: Record<string, unknown> = {};

    if (updates.title !== undefined) {
      fields.summary = updates.title;
    }

    if (updates.description !== undefined) {
      fields.description = updates.description
        ? {
            type: 'doc',
            version: 1,
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: updates.description }],
              },
            ],
          }
        : null;
    }

    if (updates.assigneeExternalId !== undefined) {
      fields.assignee = updates.assigneeExternalId
        ? { accountId: updates.assigneeExternalId }
        : null;
    }

    if (updates.priority !== undefined) {
      fields.priority = { name: mapPriorityToJira(updates.priority) };
    }

    if (updates.dueDate !== undefined) {
      fields.duedate = updates.dueDate
        ? updates.dueDate.toISOString().split('T')[0]
        : null;
    }

    if (Object.keys(fields).length > 0) {
      await this.request('PUT', `/issue/${externalId}`, { fields });
    }

    // Handle status transition separately (Jira requires transitions API)
    if (updates.status !== undefined) {
      await this.transitionIssue(externalId, updates.status);
    }

    this.logger.log(`Updated Jira issue ${externalId}`);

    // Fetch updated issue
    const issue = await this.request<JiraIssue>(
      'GET',
      `/issue/${externalId}?fields=summary,description,status,priority,assignee,reporter,duedate,created,updated,issuetype`,
    );

    return this.toNormalizedTask(issue);
  }

  /** Transition a Jira issue to match the target normalized status */
  private async transitionIssue(
    externalId: string,
    targetStatus: NormalizedTaskStatus,
  ): Promise<void> {
    const targetName = mapStatusToJira(targetStatus).toLowerCase();

    // Get available transitions
    const { transitions } = await this.request<{
      transitions: Array<{ id: string; name: string; to: { name: string; statusCategory: { key: string } } }>;
    }>('GET', `/issue/${externalId}/transitions`);

    // Find matching transition by category or name
    const transition = transitions.find(
      (t) =>
        t.to.name.toLowerCase() === targetName ||
        t.name.toLowerCase() === targetName,
    );

    if (transition) {
      await this.request('POST', `/issue/${externalId}/transitions`, {
        transition: { id: transition.id },
      });
    } else {
      this.logger.warn(
        `No matching transition found for status "${targetStatus}" on issue ${externalId}. Available: ${transitions.map((t) => t.name).join(', ')}`,
      );
    }
  }

  async deleteTask(externalId: string): Promise<void> {
    await this.request('DELETE', `/issue/${externalId}`);
    this.logger.log(`Deleted Jira issue ${externalId}`);
  }

  async getTask(externalId: string): Promise<NormalizedTask | null> {
    try {
      const issue = await this.request<JiraIssue>(
        'GET',
        `/issue/${externalId}?fields=summary,description,status,priority,assignee,reporter,duedate,created,updated,issuetype,project`,
      );
      return this.toNormalizedTask(issue);
    } catch {
      return null;
    }
  }

  async listTasks(options: ListTasksOptions): Promise<PaginatedResult<NormalizedTask>> {
    const jqlParts: string[] = [];

    if (options.projectId) {
      jqlParts.push(`project = "${this.escapeJql(options.projectId)}"`);
    }

    if (options.assigneeExternalId) {
      jqlParts.push(`assignee = "${this.escapeJql(options.assigneeExternalId)}"`);
    }

    const jql = jqlParts.length > 0 ? jqlParts.join(' AND ') : 'ORDER BY updated DESC';
    const maxResults = options.limit ?? 50;

    const data = await this.request<JiraSearchResponse>(
      'POST',
      '/search/jql',
      {
        jql: jqlParts.length > 0 ? `${jql} ORDER BY updated DESC` : jql,
        maxResults,
        ...(options.cursor && { nextPageToken: options.cursor }),
        fields: [
          'summary', 'description', 'status', 'priority',
          'assignee', 'reporter', 'duedate', 'created', 'updated', 'issuetype', 'project',
        ],
      },
    );

    const items = data.issues.map((issue) => this.toNormalizedTask(issue));

    // Filter by status if specified
    const filtered = options.statuses?.length
      ? items.filter((t) => options.statuses!.includes(t.status))
      : items;

    const hasMore = !data.isLast && !!data.nextPageToken;

    return {
      items: filtered,
      hasMore,
      cursor: hasMore ? data.nextPageToken : undefined,
      total: data.total,
    };
  }

  async searchTasks(query: string, options?: SearchOptions): Promise<NormalizedTask[]> {
    const jqlParts = [`text ~ "${this.escapeJql(query)}"`];

    if (options?.projectId) {
      jqlParts.push(`project = "${this.escapeJql(options.projectId)}"`);
    }

    const data = await this.request<JiraSearchResponse>(
      'POST',
      '/search/jql',
      {
        jql: `${jqlParts.join(' AND ')} ORDER BY updated DESC`,
        maxResults: options?.limit ?? 20,
        fields: [
          'summary', 'description', 'status', 'priority',
          'assignee', 'reporter', 'duedate', 'created', 'updated', 'issuetype', 'project',
        ],
      },
    );

    return data.issues.map((issue) => this.toNormalizedTask(issue));
  }

  async getTasksSince(since: Date, projectId?: string): Promise<NormalizedTask[]> {
    const sinceStr = since.toISOString().replace('T', ' ').substring(0, 19);
    const jqlParts = [`updated >= "${sinceStr}"`];

    if (projectId) {
      jqlParts.push(`project = "${this.escapeJql(projectId)}"`);
    }

    const data = await this.request<JiraSearchResponse>(
      'POST',
      '/search/jql',
      {
        jql: `${jqlParts.join(' AND ')} ORDER BY updated ASC`,
        maxResults: 100,
        fields: [
          'summary', 'description', 'status', 'priority',
          'assignee', 'reporter', 'duedate', 'created', 'updated', 'issuetype', 'project',
        ],
      },
    );

    return data.issues.map((issue) => this.toNormalizedTask(issue));
  }

  async getUsers(projectId?: string): Promise<ProviderUser[]> {
    // Jira v3: GET /rest/api/3/user/assignable/search?project=KEY
    const path = projectId
      ? `/user/assignable/search?project=${encodeURIComponent(projectId)}&maxResults=100`
      : '/users/search?maxResults=100';

    const users = await this.request<JiraUser[]>('GET', path);

    return users.map((user) => ({
      externalId: user.accountId,
      email: user.emailAddress ?? null,
      displayName: user.displayName,
      avatarUrl: user.avatarUrls?.['48x48'],
      active: user.active,
    }));
  }

  async getProjects(): Promise<ProviderProject[]> {
    const data = await this.request<{ values: JiraProject[] }>(
      'GET',
      '/project/search?maxResults=100&orderBy=name',
    );

    return data.values.map((project) => ({
      externalId: project.id,
      name: project.name,
      key: project.key,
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

    if (signature.length !== expectedSignature.length) return false;
    return timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature));
  }

  parseWebhookPayload(payload: unknown): WebhookEvent {
    const data = payload as Record<string, unknown>;
    const webhookEvent = data.webhookEvent as string;
    const issue = data.issue as Record<string, unknown> | undefined;

    let eventType: WebhookEventType;

    if (webhookEvent?.includes('issue')) {
      if (webhookEvent.includes('created')) {
        eventType = 'issue.created';
      } else if (webhookEvent.includes('deleted')) {
        eventType = 'issue.deleted';
      } else {
        eventType = 'issue.updated';
      }
    } else if (webhookEvent?.includes('comment')) {
      eventType = webhookEvent.includes('created') ? 'comment.created' : 'comment.updated';
    } else {
      eventType = 'issue.updated';
    }

    return {
      type: eventType,
      externalId: (issue?.id as string) ?? '',
      externalKey: (issue?.key as string) ?? undefined,
      data: (issue as Record<string, unknown>) ?? data,
      timestamp: new Date(data.timestamp as number),
    };
  }

  /** Escape a value for safe use in JQL strings */
  private escapeJql(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  mapStatusToProvider(status: NormalizedTaskStatus): string {
    return mapStatusToJira(status);
  }

  mapStatusFromProvider(providerStatus: string): NormalizedTaskStatus {
    return mapStatusFromJira(providerStatus);
  }

  mapPriorityToProvider(priority: NormalizedTaskPriority): string {
    return mapPriorityToJira(priority);
  }

  mapPriorityFromProvider(providerPriority: number | string): NormalizedTaskPriority {
    return mapPriorityFromJira(providerPriority);
  }
}
