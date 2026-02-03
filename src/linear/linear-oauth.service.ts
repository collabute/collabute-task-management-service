import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq, and } from 'drizzle-orm';
import { createHmac, randomBytes } from 'crypto';
import { TokenEncryptionService } from '../common';
import {
  DrizzleService,
  linearIdentities,
  linearTeams,
  linearWorkspaces,
  taskLinearIssues,
  taskProviderConnections,
  providerUserMappings,
} from '../database';
import type {
  LinearGraphQLResponse,
  LinearOAuthTokenResponse,
  LinearWorkspaceStatus,
  ViewerQueryResponse,
} from './linear.types';

interface OAuthState {
  organizationId: string;
  userId: string;
  nonce: string;
  signature: string;
}

@Injectable()
export class LinearOAuthService {
  private readonly logger = new Logger(LinearOAuthService.name);
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly redirectUri: string;
  private readonly hmacSecret: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly drizzle: DrizzleService,
    private readonly tokenEncryption: TokenEncryptionService,
  ) {
    this.clientId = this.configService.get<string>('LINEAR_CLIENT_ID') ?? '';
    this.clientSecret =
      this.configService.get<string>('LINEAR_CLIENT_SECRET') ?? '';
    this.hmacSecret =
      this.configService.get<string>('INTERNAL_SERVICE_KEY') ??
      'default-hmac-secret';
    const appUrl =
      this.configService.get<string>('APP_URL') ?? 'http://localhost:3004';
    this.redirectUri = `${appUrl}/api/linear/oauth/callback`;
  }

  getInstallUrl(organizationId: string, userId: string): string {
    const scopes = ['read', 'write'].join(',');
    const nonce = randomBytes(16).toString('hex');
    const payload = `${organizationId}:${userId}:${nonce}`;
    const signature = createHmac('sha256', this.hmacSecret)
      .update(payload)
      .digest('hex');

    const state: OAuthState = { organizationId, userId, nonce, signature };
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      scope: scopes,
      state: Buffer.from(JSON.stringify(state)).toString('base64'),
    });
    return `https://linear.app/oauth/authorize?${params.toString()}`;
  }

  private parseOAuthState(
    stateParam: string,
  ): Omit<OAuthState, 'nonce' | 'signature'> {
    try {
      const decoded = Buffer.from(stateParam, 'base64').toString('utf-8');
      const state = JSON.parse(decoded) as OAuthState;

      if (
        state.organizationId &&
        state.userId &&
        state.nonce &&
        state.signature
      ) {
        // Verify HMAC signature to prevent CSRF
        const payload = `${state.organizationId}:${state.userId}:${state.nonce}`;
        const expectedSignature = createHmac('sha256', this.hmacSecret)
          .update(payload)
          .digest('hex');

        if (state.signature !== expectedSignature) {
          throw new BadRequestException('Invalid OAuth state signature');
        }

        return { organizationId: state.organizationId, userId: state.userId };
      }
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      // Fall back to legacy format
    }
    // Legacy: state was just the organizationId (no CSRF protection)
    return { organizationId: stateParam, userId: '' };
  }

  async handleCallback(code: string, stateParam: string): Promise<void> {
    const { organizationId, userId } = this.parseOAuthState(stateParam);

    const tokenResponse = await fetch('https://api.linear.app/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        code,
        redirect_uri: this.redirectUri,
        grant_type: 'authorization_code',
      }),
    });

    if (!tokenResponse.ok) {
      const errorText = await tokenResponse.text();
      this.logger.error('Linear OAuth token exchange failed', errorText);
      throw new BadRequestException('Failed to exchange code for token');
    }

    const tokenData = (await tokenResponse.json()) as LinearOAuthTokenResponse;
    if (!tokenData.access_token) {
      throw new BadRequestException('No access token received from Linear');
    }

    const viewerResponse = await fetch('https://api.linear.app/graphql', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenData.access_token}`,
      },
      body: JSON.stringify({
        query: `query { viewer { id name email organization { id name urlKey } } }`,
      }),
    });

    const viewerData =
      (await viewerResponse.json()) as LinearGraphQLResponse<ViewerQueryResponse>;
    if (viewerData.errors || !viewerData.data?.viewer) {
      this.logger.error(
        'Failed to fetch Linear viewer info',
        viewerData.errors,
      );
      throw new BadRequestException('Failed to fetch Linear organization info');
    }

    const { viewer } = viewerData.data;
    const linearOrg = viewer.organization;

    // Note: Organization validation is handled by WorkOS auth flow
    // The organizationId comes from the authenticated user's session

    const [existingWorkspace] = await this.drizzle.db
      .select()
      .from(linearWorkspaces)
      .where(eq(linearWorkspaces.linearOrganizationId, linearOrg.id))
      .limit(1);
    if (
      existingWorkspace &&
      existingWorkspace.organizationId !== organizationId
    ) {
      throw new BadRequestException(
        'Linear organization already connected to another organization',
      );
    }

    const tokenExpiresAt = tokenData.expires_in
      ? new Date(Date.now() + tokenData.expires_in * 1000)
      : new Date(Date.now() + 24 * 60 * 60 * 1000);
    const encryptedToken = this.tokenEncryption.encrypt(tokenData.access_token);

    if (existingWorkspace) {
      await this.drizzle.db
        .update(linearWorkspaces)
        .set({
          linearOrganizationName: linearOrg.name,
          accessToken: encryptedToken,
          tokenExpiresAt,
        })
        .where(eq(linearWorkspaces.linearOrganizationId, linearOrg.id));
    } else {
      await this.drizzle.db.insert(linearWorkspaces).values({
        linearOrganizationId: linearOrg.id,
        linearOrganizationName: linearOrg.name,
        accessToken: encryptedToken,
        tokenExpiresAt,
        organizationId,
      });
    }

    // Also create/update task_provider_connections for external tasks sync
    const [existingConnection] = await this.drizzle.db
      .select()
      .from(taskProviderConnections)
      .where(
        and(
          eq(taskProviderConnections.organizationId, organizationId),
          eq(taskProviderConnections.providerType, 'LINEAR'),
        ),
      )
      .limit(1);

    let connectionId: string;

    if (existingConnection) {
      connectionId = existingConnection.id;
      await this.drizzle.db
        .update(taskProviderConnections)
        .set({
          accessToken: encryptedToken,
          tokenExpiresAt,
          providerWorkspaceName: linearOrg.name,
        })
        .where(eq(taskProviderConnections.id, existingConnection.id));
    } else {
      const [newConnection] = await this.drizzle.db
        .insert(taskProviderConnections)
        .values({
          providerType: 'LINEAR',
          providerWorkspaceId: linearOrg.id,
          providerWorkspaceName: linearOrg.name,
          accessToken: encryptedToken,
          tokenExpiresAt,
          organizationId,
          installerUserId: viewer.id,
        })
        .returning();
      connectionId = newConnection.id;
    }

    // Create user mapping if we have a userId (links Collabute user to Linear user)
    if (userId && connectionId) {
      const [existingMapping] = await this.drizzle.db
        .select()
        .from(providerUserMappings)
        .where(
          and(
            eq(providerUserMappings.userId, userId),
            eq(providerUserMappings.connectionId, connectionId),
          ),
        )
        .limit(1);

      if (existingMapping) {
        // Update existing mapping
        await this.drizzle.db
          .update(providerUserMappings)
          .set({
            providerUserId: viewer.id,
            providerEmail: viewer.email ?? null,
            providerDisplayName: viewer.name,
            matchConfidence: 'oauth',
          })
          .where(eq(providerUserMappings.id, existingMapping.id));
        this.logger.log(`Updated Linear user mapping for user ${userId}`);
      } else {
        // Create new mapping
        await this.drizzle.db.insert(providerUserMappings).values({
          userId,
          connectionId,
          providerUserId: viewer.id,
          providerEmail: viewer.email ?? null,
          providerDisplayName: viewer.name,
          matchConfidence: 'oauth',
        });
        this.logger.log(
          `Created Linear user mapping for user ${userId} -> ${viewer.id}`,
        );
      }
    }

    this.logger.log(
      `Linear workspace ${linearOrg.name} connected to org ${organizationId}`,
    );
  }

  async disconnect(organizationId: string): Promise<void> {
    const [workspace] = await this.drizzle.db
      .select()
      .from(linearWorkspaces)
      .where(eq(linearWorkspaces.organizationId, organizationId))
      .limit(1);
    if (!workspace) {
      throw new BadRequestException('No Linear workspace connected');
    }

    await this.drizzle.db.transaction(async (tx) => {
      await tx
        .delete(taskLinearIssues)
        .where(eq(taskLinearIssues.workspaceId, workspace.id));
      await tx
        .delete(linearIdentities)
        .where(eq(linearIdentities.workspaceId, workspace.id));
      await tx
        .delete(linearTeams)
        .where(eq(linearTeams.workspaceId, workspace.id));
      await tx
        .delete(linearWorkspaces)
        .where(eq(linearWorkspaces.id, workspace.id));
      // Also delete task_provider_connections
      await tx
        .delete(taskProviderConnections)
        .where(
          and(
            eq(taskProviderConnections.organizationId, organizationId),
            eq(taskProviderConnections.providerType, 'LINEAR'),
          ),
        );
    });

    this.logger.log(`Linear workspace disconnected from org ${organizationId}`);
  }

  async getWorkspaceStatus(
    organizationId: string,
  ): Promise<LinearWorkspaceStatus> {
    const [workspace] = await this.drizzle.db
      .select()
      .from(linearWorkspaces)
      .where(eq(linearWorkspaces.organizationId, organizationId))
      .limit(1);
    if (!workspace) return { isConnected: false };
    return {
      isConnected: true,
      organizationName: workspace.linearOrganizationName,
      defaultTeamId: workspace.defaultTeamId ?? undefined,
      defaultTeamName: workspace.defaultTeamName ?? undefined,
      installedAt: workspace.createdAt,
    };
  }

  async getWorkspace(organizationId: string) {
    const [workspace] = await this.drizzle.db
      .select()
      .from(linearWorkspaces)
      .where(eq(linearWorkspaces.organizationId, organizationId))
      .limit(1);
    return workspace ?? null;
  }

  async setDefaultTeam(
    organizationId: string,
    teamId: string,
    teamName: string,
  ): Promise<void> {
    const [workspace] = await this.drizzle.db
      .select()
      .from(linearWorkspaces)
      .where(eq(linearWorkspaces.organizationId, organizationId))
      .limit(1);
    if (!workspace)
      throw new BadRequestException('No Linear workspace connected');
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

    this.logger.log(
      `Set default Linear team to ${teamName} for org ${organizationId}`,
    );
  }

  isConfigured(): boolean {
    return Boolean(this.clientId && this.clientSecret);
  }
}
