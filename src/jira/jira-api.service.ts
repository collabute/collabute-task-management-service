import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq, and } from 'drizzle-orm';
import { JiraTokenService } from '../common';
import {
  DrizzleService,
  jiraSites,
  jiraProjects,
  taskProviderConnections,
} from '../database';
import type {
  CreateJiraIssueInput,
  JiraIssue,
  JiraProject,
  JiraUser,
  JiraWorkspaceStatus,
} from './jira.types';

interface CachedClient {
  accessToken: string;
  cloudId: string;
  connectionId: string;
}

@Injectable()
export class JiraApiService {
  private readonly logger = new Logger(JiraApiService.name);
  private readonly clients = new Map<string, CachedClient>();

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly jiraToken: JiraTokenService,
    private readonly configService: ConfigService,
  ) {}

  private async getClientForOrg(organizationId: string): Promise<CachedClient> {
    const resolved = await this.jiraToken.getValidToken(organizationId);

    const cached = this.clients.get(organizationId);
    if (cached && cached.connectionId === resolved.connectionId && cached.accessToken === resolved.accessToken) {
      return cached;
    }

    const client: CachedClient = {
      accessToken: resolved.accessToken,
      cloudId: resolved.cloudId,
      connectionId: resolved.connectionId,
    };
    this.clients.set(organizationId, client);
    return client;
  }

  private getBaseUrl(cloudId: string): string {
    return `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3`;
  }

  private async request<T>(
    organizationId: string,
    method: string,
    path: string,
    body?: Record<string, unknown>,
    isRetry = false,
  ): Promise<T> {
    const client = await this.getClientForOrg(organizationId);
    const url = `${this.getBaseUrl(client.cloudId)}${path}`;

    const response = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${client.accessToken}`,
        Accept: 'application/json',
      },
      ...(body && { body: JSON.stringify(body) }),
    });

    if (!response.ok) {
      if (response.status === 401) {
        this.clearCache(organizationId);
        if (!isRetry) {
          await this.forceRefreshToken(organizationId);
          return this.request<T>(organizationId, method, path, body, true);
        }
        throw this.jiraToken.buildReconnectException();
      }

      const errorBody = await response.text();
      this.logger.error(`Jira API ${method} ${path} failed: ${response.status} - ${errorBody}`);
      throw new BadRequestException({
        code: 'JIRA_API_REQUEST_FAILED',
        message: `Jira API request failed: ${response.status}`,
      });
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return (await response.json()) as T;
  }

  private async forceRefreshToken(organizationId: string): Promise<void> {
    const connection = await this.jiraToken.getConnection(organizationId);
    if (!connection) {
      throw this.jiraToken.buildReconnectException();
    }
    await this.jiraToken.refreshConnection(connection, organizationId);
    this.clearCache(organizationId);
  }

  async listProjects(organizationId: string): Promise<JiraProject[]> {
    const data = await this.request<{ values: JiraProject[] }>(
      organizationId,
      'GET',
      '/project/search?maxResults=100&orderBy=name',
    );
    return data.values;
  }

  async syncProjects(organizationId: string): Promise<JiraProject[]> {
    const projects = await this.listProjects(organizationId);

    const [site] = await this.drizzle.db
      .select({ id: jiraSites.id })
      .from(jiraSites)
      .where(eq(jiraSites.organizationId, organizationId))
      .limit(1);

    if (!site) {
      throw new BadRequestException({
        code: 'JIRA_NOT_CONNECTED',
        message: 'No Jira site connected',
      });
    }

    for (const project of projects) {
      const [existing] = await this.drizzle.db
        .select()
        .from(jiraProjects)
        .where(eq(jiraProjects.jiraProjectId, project.id))
        .limit(1);

      if (existing) {
        await this.drizzle.db
          .update(jiraProjects)
          .set({ jiraProjectName: project.name, jiraProjectKey: project.key })
          .where(eq(jiraProjects.id, existing.id));
      } else {
        await this.drizzle.db.insert(jiraProjects).values({
          jiraProjectId: project.id,
          jiraProjectName: project.name,
          jiraProjectKey: project.key,
          siteId: site.id,
        });
      }
    }

    this.logger.log(`Synced ${projects.length} Jira projects for org ${organizationId}`);
    return projects;
  }

  async listProjectMembers(
    organizationId: string,
    projectKey: string,
  ): Promise<JiraUser[]> {
    return this.request<JiraUser[]>(
      organizationId,
      'GET',
      `/user/assignable/search?project=${encodeURIComponent(projectKey)}&maxResults=100`,
    );
  }

  async createIssue(
    organizationId: string,
    input: CreateJiraIssueInput & { projectId: string },
  ): Promise<JiraIssue> {
    const fields: Record<string, unknown> = {
      project: { id: input.projectId },
      summary: input.summary,
      issuetype: { name: input.parentId ? 'Sub-task' : (input.issueTypeName ?? 'Task') },
    };

    if (input.parentId) {
      fields.parent = { id: input.parentId };
    }

    if (input.description) {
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

    if (input.assigneeAccountId) {
      fields.assignee = { accountId: input.assigneeAccountId };
    }

    if (input.priorityName) {
      fields.priority = { name: input.priorityName };
    }

    if (input.dueDate) {
      fields.duedate = input.dueDate;
    }

    const created = await this.request<{ id: string; key: string; self: string }>(
      organizationId,
      'POST',
      '/issue',
      { fields },
    );

    this.logger.log(`Created Jira issue ${created.key} for org ${organizationId}`);

    // Fetch full issue for return
    return this.getIssue(organizationId, created.id) as Promise<JiraIssue>;
  }

  async updateIssue(
    organizationId: string,
    issueId: string,
    input: Partial<CreateJiraIssueInput>,
  ): Promise<JiraIssue> {
    const fields: Record<string, unknown> = {};

    if (input.summary) fields.summary = input.summary;
    if (input.description) {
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
    if (input.assigneeAccountId) {
      fields.assignee = { accountId: input.assigneeAccountId };
    }
    if (input.priorityName) {
      fields.priority = { name: input.priorityName };
    }
    if (input.dueDate) {
      fields.duedate = input.dueDate;
    }

    await this.request(organizationId, 'PUT', `/issue/${issueId}`, { fields });

    this.logger.log(`Updated Jira issue ${issueId} for org ${organizationId}`);
    return this.getIssue(organizationId, issueId) as Promise<JiraIssue>;
  }

  async getIssue(organizationId: string, issueId: string): Promise<JiraIssue | null> {
    try {
      return await this.request<JiraIssue>(
        organizationId,
        'GET',
        `/issue/${issueId}?fields=summary,description,status,priority,assignee,reporter,duedate,created,updated,issuetype,parent,project`,
      );
    } catch {
      return null;
    }
  }

  async addComment(
    organizationId: string,
    issueId: string,
    body: string,
  ): Promise<{ id: string }> {
    const result = await this.request<{ id: string }>(
      organizationId,
      'POST',
      `/issue/${issueId}/comment`,
      {
        body: {
          type: 'doc',
          version: 1,
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: body }],
            },
          ],
        },
      },
    );

    this.logger.log(`Added comment to Jira issue ${issueId}`);
    return result;
  }

  async getSubTasks(organizationId: string, issueKey: string): Promise<JiraIssue[]> {
    const jql = `parent = "${issueKey}"`;
    const fields = 'summary,status,priority,assignee,issuetype,parent';
    const data = await this.request<{ issues: JiraIssue[] }>(
      organizationId,
      'GET',
      `/search?jql=${encodeURIComponent(jql)}&fields=${fields}&maxResults=50`,
    );
    return data.issues ?? [];
  }

  async getSiteUrl(organizationId: string): Promise<string | null> {
    const [site] = await this.drizzle.db
      .select({ siteUrl: jiraSites.jiraSiteUrl })
      .from(jiraSites)
      .where(eq(jiraSites.organizationId, organizationId))
      .limit(1);

    return site?.siteUrl ?? null;
  }

  async getIssueUrl(organizationId: string, issueKey: string): Promise<string | null> {
    const siteUrl = await this.getSiteUrl(organizationId);
    if (!siteUrl) return null;
    return `${siteUrl}/browse/${issueKey}`;
  }

  async getWorkspaceStatus(organizationId: string): Promise<JiraWorkspaceStatus> {
    const [site] = await this.drizzle.db
      .select()
      .from(jiraSites)
      .where(eq(jiraSites.organizationId, organizationId))
      .limit(1);

    if (!site) {
      return { isConnected: false };
    }

    return {
      isConnected: true,
      cloudId: site.jiraCloudId,
      siteUrl: site.jiraSiteUrl ?? undefined,
      siteName: site.jiraSiteName ?? undefined,
      defaultProjectId: site.defaultProjectId ?? undefined,
      defaultProjectName: site.defaultProjectName ?? undefined,
      installedAt: site.createdAt,
    };
  }

  async setDefaultProject(
    organizationId: string,
    projectId: string,
    projectName: string,
    projectKey?: string,
  ): Promise<void> {
    const [site] = await this.drizzle.db
      .select()
      .from(jiraSites)
      .where(eq(jiraSites.organizationId, organizationId))
      .limit(1);

    if (!site) {
      throw new BadRequestException('No Jira site connected');
    }

    await this.drizzle.db
      .update(jiraSites)
      .set({ defaultProjectId: projectId, defaultProjectName: projectName })
      .where(eq(jiraSites.id, site.id));

    // Also update task_provider_connections
    await this.drizzle.db
      .update(taskProviderConnections)
      .set({ defaultProjectId: projectId, defaultProjectName: projectName })
      .where(
        and(
          eq(taskProviderConnections.organizationId, organizationId),
          eq(taskProviderConnections.providerType, 'JIRA'),
        ),
      );

    this.logger.log(`Set default Jira project to ${projectName} for org ${organizationId}`);

    // Notify gateway to re-scope webhook to the new project
    if (projectKey) {
      this.notifyWebhookScopeUpdate(organizationId, projectKey);
    }
  }

  clearCache(organizationId: string): void {
    this.clients.delete(organizationId);
  }

  private notifyWebhookScopeUpdate(organizationId: string, projectKey: string): void {
    const gatewayUrl = this.configService.get<string>('API_GATEWAY_URL') ?? 'http://localhost:8080';
    const internalKey = this.configService.get<string>('INTERNAL_SERVICE_KEY');

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (internalKey) headers['x-internal-key'] = internalKey;

    fetch(`${gatewayUrl}/internal/jira/webhook/update-scope`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ organizationId, projectKey }),
    }).catch((error) => {
      this.logger.warn(`Failed to notify gateway of Jira webhook scope update: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}
