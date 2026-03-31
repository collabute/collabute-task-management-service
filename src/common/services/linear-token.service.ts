import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq, and } from 'drizzle-orm';
import { DrizzleService } from '../../database';
import {
  linearAgentInstallations,
  taskProviderConnections,
  type TaskProviderConnection,
} from '../../database/schema';
import { TokenEncryptionService } from './token-encryption.service';

/** Buffer before actual expiry to avoid race conditions */
const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;
const LINEAR_TOKEN_URL = 'https://api.linear.app/oauth/token';

const LINEAR_RECONNECT_REQUIRED_CODE = 'LINEAR_RECONNECT_REQUIRED';
const LINEAR_AGENT_INSTALL_REQUIRED_CODE = 'LINEAR_AGENT_INSTALL_REQUIRED';

export type LinearTokenPolicy = 'agent_first_fallback' | 'workspace_only' | 'agent_only';
export type LinearTokenSource = 'agent' | 'workspace';

interface LinearTokenRefreshResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
}

export interface ResolvedLinearToken {
  accessToken: string;
  connectionId: string;
  tokenSource: LinearTokenSource;
  tokenPolicy: LinearTokenPolicy;
}

@Injectable()
export class LinearTokenService {
  private readonly logger = new Logger(LinearTokenService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly tokenEncryption: TokenEncryptionService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Get a valid, decrypted Linear access token for an organization.
   * Handles token policy (agent vs workspace), expiry checks, and auto-refresh.
   */
  async getValidToken(organizationId: string): Promise<ResolvedLinearToken> {
    const connection = await this.getConnection(organizationId);
    if (!connection) {
      throw new BadRequestException({
        code: 'LINEAR_NOT_CONNECTED',
        message: 'No Linear workspace connected',
      });
    }

    return this.resolveTokenWithPolicy(organizationId, connection);
  }

  /**
   * Get the task_provider_connections record for an org's Linear connection.
   */
  async getConnection(organizationId: string): Promise<TaskProviderConnection | null> {
    const [connection] = await this.drizzle.db
      .select()
      .from(taskProviderConnections)
      .where(
        and(
          eq(taskProviderConnections.organizationId, organizationId),
          eq(taskProviderConnections.providerType, 'LINEAR'),
        ),
      )
      .limit(1);

    return connection ?? null;
  }

  /**
   * Refresh the Linear OAuth token for a connection.
   * Updates task_provider_connections with new tokens.
   */
  async refreshConnection(
    connection: TaskProviderConnection,
    organizationId: string,
  ): Promise<TaskProviderConnection> {
    if (!connection.refreshToken) {
      throw this.buildReconnectException();
    }

    const clientId = this.configService.get<string>('LINEAR_CLIENT_ID');
    const clientSecret = this.configService.get<string>('LINEAR_CLIENT_SECRET');
    if (!clientId || !clientSecret) {
      this.logger.error(
        `Missing LINEAR_CLIENT_ID/LINEAR_CLIENT_SECRET; cannot refresh token for org ${organizationId}`,
      );
      throw this.buildReconnectException();
    }

    try {
      const decryptedRefreshToken = this.tokenEncryption.decrypt(connection.refreshToken);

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
        throw this.buildReconnectException();
      }

      const tokenData = (await response.json()) as LinearTokenRefreshResponse;
      if (!tokenData.access_token) {
        this.logger.warn(
          `Linear token refresh returned no access token for org ${organizationId}`,
        );
        throw this.buildReconnectException();
      }

      const encryptedAccessToken = this.tokenEncryption.encrypt(tokenData.access_token);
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
        throw this.buildReconnectException();
      }

      this.logger.log(`Refreshed Linear access token for org ${organizationId}`);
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
      throw this.buildReconnectException();
    }
  }

  isTokenValid(expiresAt: Date | null): boolean {
    if (!expiresAt) return true;
    return expiresAt.getTime() > Date.now() + TOKEN_EXPIRY_BUFFER_MS;
  }

  isReconnectRequiredError(error: unknown): boolean {
    if (!(error instanceof BadRequestException)) return false;
    const response = error.getResponse();
    if (!response || typeof response !== 'object') return false;
    return (response as { code?: string }).code === LINEAR_RECONNECT_REQUIRED_CODE;
  }

  isLinearAuthError(error: unknown): boolean {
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

  buildReconnectException() {
    return new BadRequestException({
      code: LINEAR_RECONNECT_REQUIRED_CODE,
      message: 'Linear access token expired. Please reconnect your workspace.',
    });
  }

  buildAgentInstallException() {
    return new BadRequestException({
      code: LINEAR_AGENT_INSTALL_REQUIRED_CODE,
      message:
        'Linear agent installation is required for this operation. Please install or re-enable the Linear agent.',
    });
  }

  private async resolveTokenWithPolicy(
    organizationId: string,
    connection: TaskProviderConnection,
  ): Promise<ResolvedLinearToken> {
    const policy = this.getLinearTokenPolicy();

    if (policy !== 'workspace_only') {
      const agentToken = await this.getActiveAgentToken(organizationId);
      if (agentToken) {
        return {
          accessToken: agentToken,
          connectionId: connection.id,
          tokenSource: 'agent',
          tokenPolicy: policy,
        };
      } else if (policy === 'agent_only') {
        throw this.buildAgentInstallException();
      }
    }

    return this.resolveWorkspaceToken(organizationId, connection);
  }

  private async resolveWorkspaceToken(
    organizationId: string,
    connection: TaskProviderConnection,
  ): Promise<ResolvedLinearToken> {
    let resolvedConnection = connection;

    if (!this.isTokenValid(connection.tokenExpiresAt)) {
      this.logger.warn(`Token expired for Linear connection in org ${organizationId}`);
      resolvedConnection = await this.refreshConnection(connection, organizationId);
    }

    const decryptedToken = this.tokenEncryption.decrypt(resolvedConnection.accessToken);
    return {
      accessToken: decryptedToken,
      connectionId: resolvedConnection.id,
      tokenSource: 'workspace',
      tokenPolicy: this.getLinearTokenPolicy(),
    };
  }

  private async getActiveAgentToken(organizationId: string): Promise<string | null> {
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

  private getLinearTokenPolicy(): LinearTokenPolicy {
    const configured = this.configService.get<string>('LINEAR_TOKEN_POLICY')?.toLowerCase();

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
}
