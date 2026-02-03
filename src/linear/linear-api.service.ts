import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { TokenEncryptionService } from '../common';
import { DrizzleService, linearTeams, linearWorkspaces } from '../database';
import {
  LinearGraphQLResponseSchema,
  type CreateLinearIssueInput,
  type IssueCreateMutationResponse,
  type IssueUpdateMutationResponse,
  type LinearGraphQLResponse,
  type LinearIssue,
  type LinearTeam,
  type LinearUser,
  type TeamMembersQueryResponse,
  type TeamsQueryResponse,
  type ViewerQueryResponse,
} from './linear.types';

interface CachedClient {
  accessToken: string;
  workspaceId: string;
  tokenExpiresAt: Date | null;
}

const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

@Injectable()
export class LinearApiService {
  private readonly logger = new Logger(LinearApiService.name);
  private readonly clients = new Map<string, CachedClient>();
  private readonly apiUrl = 'https://api.linear.app/graphql';

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly tokenEncryption: TokenEncryptionService,
  ) {}

  private async getClientForOrg(organizationId: string): Promise<CachedClient> {
    const cached = this.clients.get(organizationId);
    if (cached && this.isTokenValid(cached.tokenExpiresAt)) return cached;

    const [workspace] = await this.drizzle.db
      .select()
      .from(linearWorkspaces)
      .where(eq(linearWorkspaces.organizationId, organizationId))
      .limit(1);
    if (!workspace)
      throw new BadRequestException('No Linear workspace connected');
    if (!this.isTokenValid(workspace.tokenExpiresAt)) {
      this.logger.warn(`Linear token expired for org ${organizationId}`);
      throw new BadRequestException(
        'Linear access token expired. Please reconnect your Linear workspace.',
      );
    }

    const decryptedToken = this.tokenEncryption.decrypt(workspace.accessToken);
    const client: CachedClient = {
      accessToken: decryptedToken,
      workspaceId: workspace.id,
      tokenExpiresAt: workspace.tokenExpiresAt,
    };
    this.clients.set(organizationId, client);
    return client;
  }

  private isTokenValid(expiresAt: Date | null): boolean {
    if (!expiresAt) return false;
    return expiresAt.getTime() > Date.now() + TOKEN_EXPIRY_BUFFER_MS;
  }

  private async executeQuery<T>(
    organizationId: string,
    query: string,
    variables?: Record<string, unknown>,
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
        throw new BadRequestException(
          'Linear access token is invalid. Please reconnect your Linear workspace.',
        );
      }
      throw new BadRequestException('Linear API request failed');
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
        throw new BadRequestException(
          'Linear access token is invalid. Please reconnect your Linear workspace.',
        );
      }
      throw new BadRequestException(
        `Linear API error: ${data.errors.map((e) => e.message).join(', ')}`,
      );
    }

    if (!data.data)
      throw new BadRequestException('No data returned from Linear API');
    return data.data;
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
    const client = await this.getClientForOrg(organizationId);
    const teams = await this.listTeams(organizationId);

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
          workspaceId: client.workspaceId,
        });
      }
    }
    this.logger.log(
      `Synced ${teams.length} Linear teams for org ${organizationId}`,
    );
    return teams;
  }

  async listTeamMembers(
    organizationId: string,
    teamId: string,
  ): Promise<LinearUser[]> {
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
    const data = await this.executeQuery<IssueCreateMutationResponse>(
      organizationId,
      mutation,
      variables,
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
      },
    };
    const data = await this.executeQuery<IssueUpdateMutationResponse>(
      organizationId,
      mutation,
      variables,
    );
    if (!data.issueUpdate.success || !data.issueUpdate.issue)
      throw new BadRequestException('Failed to update Linear issue');
    this.logger.log(
      `Updated Linear issue ${data.issueUpdate.issue.identifier} for org ${organizationId}`,
    );
    return data.issueUpdate.issue;
  }

  async getActiveSprint(organizationId: string): Promise<{
    id: string;
    name: string;
    startsAt: string;
    endsAt: string;
    openIssueCount?: number;
    inProgressCount?: number;
  } | null> {
    try {
      // Get default team's active cycle
      const [workspace] = await this.drizzle.db
        .select({ defaultTeamId: linearWorkspaces.defaultTeamId })
        .from(linearWorkspaces)
        .where(eq(linearWorkspaces.organizationId, organizationId))
        .limit(1);

      if (!workspace?.defaultTeamId) return null;

      const data = await this.executeQuery<{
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
        };
      }>(
        organizationId,
        `query($teamId: String!) {
          team(id: $teamId) {
            activeCycle {
              id name startsAt endsAt
              issueCountHistory completedIssueCountHistory progress
            }
          }
        }`,
        { teamId: workspace.defaultTeamId },
      );

      const cycle = data.team.activeCycle;
      if (!cycle) return null;

      const totalIssues = cycle.issueCountHistory.at(-1) ?? 0;
      const completedIssues = cycle.completedIssueCountHistory.at(-1) ?? 0;
      const openIssues = totalIssues - completedIssues;
      const inProgress = Math.round(openIssues * cycle.progress);

      return {
        id: cycle.id,
        name: cycle.name,
        startsAt: cycle.startsAt,
        endsAt: cycle.endsAt,
        openIssueCount: openIssues,
        inProgressCount: inProgress,
      };
    } catch (error) {
      this.logger.debug(
        `Could not fetch active sprint: ${error instanceof Error ? error.message : 'Unknown'}`,
      );
      return null;
    }
  }

  async getIssue(
    organizationId: string,
    issueId: string,
  ): Promise<LinearIssue | null> {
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

  clearCache(organizationId: string): void {
    this.clients.delete(organizationId);
  }
}
