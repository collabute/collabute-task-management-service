import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq, and } from 'drizzle-orm';
import { LinearTokenService } from '../common';
import {
  DrizzleService,
  linearTeams,
  linearWorkspaces,
  taskProviderConnections,
} from '../database';
import {
  LinearGraphQLResponseSchema,
  type CreateLinearIssueInput,
  type IssueCreateMutationResponse,
  type IssueUpdateMutationResponse,
  type LinearGraphQLResponse,
  type LinearIssue,
  type LinearTeam,
  type LinearUser,
  type LinearWorkspaceStatus,
  type TeamMembersQueryResponse,
  type TeamsQueryResponse,
  type ViewerQueryResponse,
} from './linear.types';

interface CachedClient {
  accessToken: string;
  connectionId: string;
}

@Injectable()
export class LinearApiService {
  private readonly logger = new Logger(LinearApiService.name);
  private readonly clients = new Map<string, CachedClient>();
  private readonly apiUrl = 'https://api.linear.app/graphql';

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly linearToken: LinearTokenService,
    private readonly configService: ConfigService,
  ) {}

  private async getClientForOrg(organizationId: string): Promise<CachedClient> {
    const resolved = await this.linearToken.getValidToken(organizationId);

    const cached = this.clients.get(organizationId);
    if (cached && cached.connectionId === resolved.connectionId) {
      return cached;
    }

    const client: CachedClient = {
      accessToken: resolved.accessToken,
      connectionId: resolved.connectionId,
    };
    this.clients.set(organizationId, client);
    return client;
  }

  private async executeQuery<T>(
    organizationId: string,
    query: string,
    variables?: Record<string, unknown>,
    isRetry = false,
    operationName = 'LinearGraphQL',
  ): Promise<T> {
    const client = await this.getClientForOrg(organizationId);
    const response = await fetch(this.apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${client.accessToken}`,
      },
      body: JSON.stringify({ query, variables }),
    });

    if (!response.ok) {
      if (response.status === 401) {
        this.clearCache(organizationId);
        if (!isRetry) {
          await this.forceRefreshToken(organizationId);
          return this.executeQuery<T>(organizationId, query, variables, true, operationName);
        }
        throw this.linearToken.buildReconnectException();
      }
      const errorBody = await response.text().catch(() => '');
      this.logger.warn(
        `Linear API request failed operation=${operationName} organizationId=${organizationId} status=${
          response.status
        } variables=${JSON.stringify(this.summarizeVariables(variables))} body=${this.truncate(
          errorBody,
        )}`,
      );
      throw new BadRequestException({
        code: 'LINEAR_API_REQUEST_FAILED',
        message: 'Linear API request failed',
        details: {
          operation: operationName,
          responseStatus: response.status,
          responseBody: this.truncate(errorBody),
          variables: this.summarizeVariables(variables),
        },
      });
    }

    const rawData: unknown = await response.json();
    const validated = LinearGraphQLResponseSchema.parse(rawData);
    const data = validated as LinearGraphQLResponse<T>;

    if (data.errors?.length) {
      const isAuthError = data.errors.some(
        (e) =>
          e.message.toLowerCase().includes('unauthorized') ||
          e.message.toLowerCase().includes('authentication'),
      );
      if (isAuthError) {
        this.clearCache(organizationId);
        if (!isRetry) {
          await this.forceRefreshToken(organizationId);
          return this.executeQuery<T>(organizationId, query, variables, true, operationName);
        }
        throw this.linearToken.buildReconnectException();
      }
      const messages = data.errors.map((e) => e.message);
      this.logger.warn(
        `Linear GraphQL rejected request operation=${operationName} organizationId=${organizationId} errors=${JSON.stringify(
          messages,
        )} variables=${JSON.stringify(this.summarizeVariables(variables))}`,
      );
      throw new BadRequestException({
        code: this.getLinearErrorCode(messages),
        message: `Linear API error: ${messages.join(', ')}`,
        details: {
          operation: operationName,
          linearErrors: messages,
          variables: this.summarizeVariables(variables),
        },
      });
    }

    if (!data.data) {
      throw new BadRequestException({
        code: 'LINEAR_API_REQUEST_FAILED',
        message: 'No data returned from Linear API',
      });
    }
    return data.data;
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
        stateId: fields.stateId,
        hasAssigneeId: typeof fields.assigneeId === 'string' && fields.assigneeId.length > 0,
        parentId: fields.parentId,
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

  /** Force a token refresh and clear the cached client */
  private async forceRefreshToken(organizationId: string): Promise<void> {
    const resolved = await this.linearToken.getValidToken(organizationId);

    // Agent tokens are managed externally; just clear the client cache
    if (resolved.tokenSource === 'agent') {
      this.clearCache(organizationId);
      return;
    }

    const connection = await this.linearToken.getConnection(organizationId);
    if (!connection) {
      throw this.linearToken.buildReconnectException();
    }
    await this.linearToken.refreshConnection(connection, organizationId);
    this.clearCache(organizationId);
  }

  async getViewer(organizationId: string): Promise<ViewerQueryResponse> {
    return this.executeQuery<ViewerQueryResponse>(
      organizationId,
      `query { viewer { id name email organization { id name urlKey } } }`,
    );
  }

  async listTeams(organizationId: string): Promise<LinearTeam[]> {
    const data = await this.executeQuery<TeamsQueryResponse>(
      organizationId,
      `query { teams { nodes { id name key } } }`,
    );
    return data.teams.nodes;
  }

  async syncTeams(organizationId: string): Promise<LinearTeam[]> {
    const teams = await this.listTeams(organizationId);

    const [workspace] = await this.drizzle.db
      .select({ id: linearWorkspaces.id })
      .from(linearWorkspaces)
      .where(eq(linearWorkspaces.organizationId, organizationId))
      .limit(1);

    if (!workspace) {
      throw new BadRequestException({
        code: 'LINEAR_NOT_CONNECTED',
        message: 'No Linear workspace connected',
      });
    }

    for (const team of teams) {
      const [existing] = await this.drizzle.db
        .select()
        .from(linearTeams)
        .where(eq(linearTeams.linearTeamId, team.id))
        .limit(1);
      if (existing) {
        await this.drizzle.db
          .update(linearTeams)
          .set({ linearTeamName: team.name, linearTeamKey: team.key })
          .where(eq(linearTeams.id, existing.id));
      } else {
        await this.drizzle.db.insert(linearTeams).values({
          linearTeamId: team.id,
          linearTeamName: team.name,
          linearTeamKey: team.key,
          workspaceId: workspace.id,
        });
      }
    }
    this.logger.log(`Synced ${teams.length} Linear teams for org ${organizationId}`);
    return teams;
  }

  async listTeamMembers(organizationId: string, teamId: string): Promise<LinearUser[]> {
    const data = await this.executeQuery<TeamMembersQueryResponse>(
      organizationId,
      `query($teamId: String!) { team(id: $teamId) { members { nodes { id name email displayName avatarUrl active } } } }`,
      { teamId },
    );
    return data.team.members.nodes;
  }

  async createIssue(
    organizationId: string,
    input: CreateLinearIssueInput & { teamId: string },
  ): Promise<LinearIssue> {
    const mutation = `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier title description url priority state { id name } assignee { id name email } createdAt } } }`;
    const variables = {
      input: {
        teamId: input.teamId,
        title: input.title,
        ...(input.description && { description: input.description }),
        ...(input.assigneeId && { assigneeId: input.assigneeId }),
        ...(input.priority !== undefined && { priority: input.priority }),
        ...(input.dueDate && { dueDate: input.dueDate }),
      },
    };
    this.logger.log(
      `Linear API issueCreate request organizationId=${organizationId} variables=${JSON.stringify(
        this.summarizeVariables(variables),
      )}`,
    );
    const data = await this.executeQuery<IssueCreateMutationResponse>(
      organizationId,
      mutation,
      variables,
      false,
      'linearApi.issueCreate',
    );
    if (!data.issueCreate.success || !data.issueCreate.issue)
      throw new BadRequestException('Failed to create Linear issue');
    this.logger.log(
      `Created Linear issue ${data.issueCreate.issue.identifier} for org ${organizationId}`,
    );
    return data.issueCreate.issue;
  }

  async updateIssue(
    organizationId: string,
    issueId: string,
    input: Partial<CreateLinearIssueInput>,
  ): Promise<LinearIssue> {
    const mutation = `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { id identifier title description url priority state { id name } assignee { id name email } createdAt } } }`;
    const variables = {
      id: issueId,
      input: {
        ...(input.title && { title: input.title }),
        ...(input.description && { description: input.description }),
        ...(input.assigneeId && { assigneeId: input.assigneeId }),
        ...(input.priority !== undefined && { priority: input.priority }),
        ...(input.dueDate && { dueDate: input.dueDate }),
        ...(input.stateId && { stateId: input.stateId }),
      },
    };
    this.logger.log(
      `Linear API issueUpdate request organizationId=${organizationId} variables=${JSON.stringify(
        this.summarizeVariables(variables),
      )}`,
    );
    const data = await this.executeQuery<IssueUpdateMutationResponse>(
      organizationId,
      mutation,
      variables,
      false,
      'linearApi.issueUpdate',
    );
    if (!data.issueUpdate.success || !data.issueUpdate.issue)
      throw new BadRequestException('Failed to update Linear issue');
    this.logger.log(
      `Updated Linear issue ${data.issueUpdate.issue.identifier} for org ${organizationId}`,
    );
    return data.issueUpdate.issue;
  }

  async getActiveSprint(
    organizationId: string,
    projectOrTeamId?: string,
  ): Promise<{
    id: string;
    name: string;
    startsAt: string;
    endsAt: string;
    openIssueCount?: number;
    inProgressCount?: number;
  } | null> {
    try {
      const provided = projectOrTeamId?.trim();

      // No id supplied: fall back to the workspace default team.
      if (!provided) {
        const defaultTeamId = await this.getDefaultTeamId(organizationId);
        if (!defaultTeamId) return null;
        const result = await this.fetchActiveCycleForTeam(organizationId, defaultTeamId);
        return result.sprint;
      }

      // Common case: synced Linear tasks store the team id, so query directly.
      const direct = await this.fetchActiveCycleForTeam(organizationId, provided);
      if (direct.status === 'ok') return direct.sprint;

      // Provided id was not a team — resolve it as a Linear project → team.
      // Do NOT fall back to the default team here: an explicit id that matches
      // nothing should report no sprint rather than another team's cycle.
      const teamIdFromProject = await this.tryResolveTeamIdFromLinearProject(
        organizationId,
        provided,
      );
      if (!teamIdFromProject) return null;

      const viaProject = await this.fetchActiveCycleForTeam(
        organizationId,
        teamIdFromProject,
      );
      return viaProject.sprint;
    } catch (error) {
      this.logger.debug(
        `Could not fetch active sprint: ${error instanceof Error ? error.message : 'Unknown'}`,
      );
      return null;
    }
  }

  private async fetchActiveCycleForTeam(
    organizationId: string,
    teamId: string,
  ): Promise<{
    status: 'ok' | 'team-not-found';
    sprint: {
      id: string;
      name: string;
      startsAt: string;
      endsAt: string;
      openIssueCount?: number;
      inProgressCount?: number;
    } | null;
  }> {
    let data: {
      team: {
        activeCycle: {
          id: string;
          name: string;
          startsAt: string;
          endsAt: string;
          issueCountHistory: number[];
          completedIssueCountHistory: number[];
          progress: number;
        } | null;
      } | null;
    };

    try {
      data = await this.executeQuery(
        organizationId,
        `query($teamId: String!) {
          team(id: $teamId) {
            activeCycle {
              id name startsAt endsAt
              issueCountHistory completedIssueCountHistory progress
            }
          }
        }`,
        { teamId },
      );
    } catch (error) {
      // A non-team id (e.g. a Linear project id) surfaces as a reference error.
      if (this.isReferenceNotFoundError(error)) {
        return { status: 'team-not-found', sprint: null };
      }
      throw error;
    }

    if (!data.team) return { status: 'team-not-found', sprint: null };

    const cycle = data.team.activeCycle;
    if (!cycle) return { status: 'ok', sprint: null };

    const totalIssues = cycle.issueCountHistory.at(-1) ?? 0;
    const completedIssues = cycle.completedIssueCountHistory.at(-1) ?? 0;
    const openIssues = totalIssues - completedIssues;
    const inProgress = Math.round(openIssues * cycle.progress);

    return {
      status: 'ok',
      sprint: {
        id: cycle.id,
        name: cycle.name,
        startsAt: cycle.startsAt,
        endsAt: cycle.endsAt,
        openIssueCount: openIssues,
        inProgressCount: inProgress,
      },
    };
  }

  private async getDefaultTeamId(organizationId: string): Promise<string | undefined> {
    const [workspace] = await this.drizzle.db
      .select({ defaultTeamId: linearWorkspaces.defaultTeamId })
      .from(linearWorkspaces)
      .where(eq(linearWorkspaces.organizationId, organizationId))
      .limit(1);
    return workspace?.defaultTeamId ?? undefined;
  }

  private async tryResolveTeamIdFromLinearProject(
    organizationId: string,
    projectId: string,
  ): Promise<string | null> {
    try {
      const data = await this.executeQuery<{
        project: { teams: { nodes: Array<{ id: string }> } } | null;
      }>(
        organizationId,
        `query($id: String!) {
          project(id: $id) {
            teams { nodes { id } }
          }
        }`,
        { id: projectId },
      );
      const teams = data.project?.teams.nodes ?? [];
      if (teams.length > 1) {
        // Linear projects can span multiple teams; we use the first team's
        // cycle. Multi-team projects may need richer per-team handling later.
        this.logger.debug(
          `Linear project ${projectId} spans ${teams.length} teams; using first team ${teams[0]?.id} for sprint summary`,
        );
      }
      return teams[0]?.id ?? null;
    } catch {
      return null;
    }
  }

  private isReferenceNotFoundError(error: unknown): boolean {
    if (!(error instanceof BadRequestException)) return false;
    const response = error.getResponse();
    if (typeof response !== 'object' || response === null) return false;
    return (
      (response as { code?: string }).code === 'LINEAR_API_REFERENCE_NOT_FOUND'
    );
  }

  async getIssue(organizationId: string, issueId: string): Promise<LinearIssue | null> {
    try {
      const data = await this.executeQuery<{ issue: LinearIssue }>(
        organizationId,
        `query($id: String!) { issue(id: $id) { id identifier title description url priority state { id name } assignee { id name email } createdAt } }`,
        { id: issueId },
      );
      return data.issue;
    } catch {
      return null;
    }
  }

  /**
   * Create a sub-issue under a parent issue.
   * Uses the parent's team automatically.
   */
  async createSubIssue(
    organizationId: string,
    parentIssueId: string,
    input: {
      title: string;
      description?: string;
      priority?: number;
    },
  ): Promise<LinearIssue> {
    // First get the parent issue to find its team
    const parentData = await this.executeQuery<{
      issue: { id: string; team: { id: string } };
    }>(organizationId, `query($id: String!) { issue(id: $id) { id team { id } } }`, {
      id: parentIssueId,
    });

    const teamId = parentData.issue.team.id;

    const mutation = `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier title description url priority state { id name } assignee { id name email } createdAt } } }`;
    const variables = {
      input: {
        teamId,
        parentId: parentIssueId,
        title: input.title,
        ...(input.description && { description: input.description }),
        ...(input.priority !== undefined && { priority: input.priority }),
      },
    };

    const data = await this.executeQuery<IssueCreateMutationResponse>(
      organizationId,
      mutation,
      variables,
    );

    if (!data.issueCreate.success || !data.issueCreate.issue) {
      throw new BadRequestException('Failed to create Linear sub-issue');
    }

    this.logger.log(
      `Created Linear sub-issue ${data.issueCreate.issue.identifier} under ${parentIssueId}`,
    );
    return data.issueCreate.issue;
  }

  /**
   * Add a comment to an issue.
   */
  async addComment(
    organizationId: string,
    issueId: string,
    body: string,
  ): Promise<{ id: string; body: string }> {
    const mutation = `mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id body } } }`;
    const variables = {
      input: {
        issueId,
        body,
      },
    };

    const data = await this.executeQuery<{
      commentCreate: {
        success: boolean;
        comment?: { id: string; body: string };
      };
    }>(organizationId, mutation, variables);

    if (!data.commentCreate.success || !data.commentCreate.comment) {
      throw new BadRequestException('Failed to add comment to Linear issue');
    }

    this.logger.log(`Added comment to Linear issue ${issueId}`);
    return data.commentCreate.comment;
  }

  /**
   * Get issue with full context (sub-issues, parent).
   */
  async getIssueWithContext(
    organizationId: string,
    issueId: string,
  ): Promise<{
    issue: LinearIssue;
    subIssues: LinearIssue[];
    parentIssue: LinearIssue | null;
  } | null> {
    try {
      const data = await this.executeQuery<{
        issue: LinearIssue & {
          children: { nodes: LinearIssue[] };
          parent?: LinearIssue;
        };
      }>(
        organizationId,
        `query($id: String!) { 
          issue(id: $id) { 
            id identifier title description url priority 
            state { id name } 
            assignee { id name email } 
            createdAt
            children { nodes { id identifier title description url priority state { id name } } }
            parent { id identifier title description url priority state { id name } }
          } 
        }`,
        { id: issueId },
      );

      return {
        issue: data.issue,
        subIssues: data.issue.children?.nodes ?? [],
        parentIssue: data.issue.parent ?? null,
      };
    } catch {
      return null;
    }
  }

  clearCache(organizationId: string): void {
    this.clients.delete(organizationId);
  }

  /**
   * Get workspace connection status.
   * Moved from LinearOAuthService since OAuth is now in gateway.
   */
  async getWorkspaceStatus(organizationId: string): Promise<LinearWorkspaceStatus> {
    const [workspace] = await this.drizzle.db
      .select()
      .from(linearWorkspaces)
      .where(eq(linearWorkspaces.organizationId, organizationId))
      .limit(1);

    if (!workspace) {
      return { isConnected: false };
    }

    return {
      isConnected: true,
      organizationName: workspace.linearOrganizationName ?? undefined,
      defaultTeamId: workspace.defaultTeamId ?? undefined,
      defaultTeamName: workspace.defaultTeamName ?? undefined,
      installedAt: workspace.createdAt,
    };
  }

  /**
   * Set the default team for Linear integration.
   * Moved from LinearOAuthService since OAuth is now in gateway.
   */
  async setDefaultTeam(organizationId: string, teamId: string, teamName: string): Promise<void> {
    const [workspace] = await this.drizzle.db
      .select()
      .from(linearWorkspaces)
      .where(eq(linearWorkspaces.organizationId, organizationId))
      .limit(1);

    if (!workspace) {
      throw new BadRequestException('No Linear workspace connected');
    }

    await this.drizzle.db
      .update(linearWorkspaces)
      .set({ defaultTeamId: teamId, defaultTeamName: teamName })
      .where(eq(linearWorkspaces.id, workspace.id));

    // Also update task_provider_connections defaultProjectId
    await this.drizzle.db
      .update(taskProviderConnections)
      .set({ defaultProjectId: teamId, defaultProjectName: teamName })
      .where(
        and(
          eq(taskProviderConnections.organizationId, organizationId),
          eq(taskProviderConnections.providerType, 'LINEAR'),
        ),
      );

    this.logger.log(`Set default Linear team to ${teamName} for org ${organizationId}`);

    // Notify gateway to re-scope webhook to the new team
    this.notifyWebhookScopeUpdate(organizationId, teamId);
  }

  private notifyWebhookScopeUpdate(organizationId: string, teamId: string): void {
    const gatewayUrl = this.configService.get<string>('API_GATEWAY_URL') ?? 'http://localhost:8080';
    const internalKey = this.configService.get<string>('INTERNAL_SERVICE_KEY');

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (internalKey) headers['x-internal-key'] = internalKey;

    fetch(`${gatewayUrl}/internal/linear/webhook/update-scope`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ organizationId, teamId }),
    }).catch((error) => {
      this.logger.warn(`Failed to notify gateway of webhook scope update: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}
