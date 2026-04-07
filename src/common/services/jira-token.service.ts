import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq, and } from 'drizzle-orm';
import { DrizzleService } from '../../database';
import {
  taskProviderConnections,
  type TaskProviderConnection,
} from '../../database/schema';
import { TokenEncryptionService } from './token-encryption.service';

const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;
const JIRA_TOKEN_URL = 'https://auth.atlassian.com/oauth/token';

const JIRA_RECONNECT_REQUIRED_CODE = 'JIRA_RECONNECT_REQUIRED';

interface JiraTokenRefreshResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

export interface ResolvedJiraToken {
  accessToken: string;
  connectionId: string;
  cloudId: string;
}

@Injectable()
export class JiraTokenService {
  private readonly logger = new Logger(JiraTokenService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly tokenEncryption: TokenEncryptionService,
    private readonly configService: ConfigService,
  ) {}

  async getValidToken(organizationId: string): Promise<ResolvedJiraToken> {
    const connection = await this.getConnection(organizationId);
    if (!connection) {
      throw new BadRequestException({
        code: 'JIRA_NOT_CONNECTED',
        message: 'No Jira workspace connected',
      });
    }

    return this.resolveToken(organizationId, connection);
  }

  async getConnection(organizationId: string): Promise<TaskProviderConnection | null> {
    const [connection] = await this.drizzle.db
      .select()
      .from(taskProviderConnections)
      .where(
        and(
          eq(taskProviderConnections.organizationId, organizationId),
          eq(taskProviderConnections.providerType, 'JIRA'),
        ),
      )
      .limit(1);

    return connection ?? null;
  }

  async refreshConnection(
    connection: TaskProviderConnection,
    organizationId: string,
  ): Promise<TaskProviderConnection> {
    if (!connection.refreshToken) {
      throw this.buildReconnectException();
    }

    const clientId = this.configService.get<string>('JIRA_CLIENT_ID');
    const clientSecret = this.configService.get<string>('JIRA_CLIENT_SECRET');
    if (!clientId || !clientSecret) {
      this.logger.error(
        `Missing JIRA_CLIENT_ID/JIRA_CLIENT_SECRET; cannot refresh token for org ${organizationId}`,
      );
      throw this.buildReconnectException();
    }

    try {
      const decryptedRefreshToken = this.tokenEncryption.decrypt(connection.refreshToken);

      const response = await fetch(JIRA_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: decryptedRefreshToken,
        }),
      });

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        this.logger.warn(
          `Jira token refresh failed for org ${organizationId}: ${response.status} ${errorBody}`,
        );
        throw this.buildReconnectException();
      }

      const tokenData = (await response.json()) as JiraTokenRefreshResponse;
      if (!tokenData.access_token) {
        this.logger.warn(
          `Jira token refresh returned no access token for org ${organizationId}`,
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

      this.logger.log(`Refreshed Jira access token for org ${organizationId}`);
      return updatedConnection;
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.logger.error(
        `Failed to refresh Jira token for org ${organizationId}: ${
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
    return (response as { code?: string }).code === JIRA_RECONNECT_REQUIRED_CODE;
  }

  buildReconnectException() {
    return new BadRequestException({
      code: JIRA_RECONNECT_REQUIRED_CODE,
      message: 'Jira access token expired. Please reconnect your workspace.',
    });
  }

  private async resolveToken(
    organizationId: string,
    connection: TaskProviderConnection,
  ): Promise<ResolvedJiraToken> {
    let resolvedConnection = connection;

    if (!this.isTokenValid(connection.tokenExpiresAt)) {
      this.logger.warn(`Token expired for Jira connection in org ${organizationId}`);
      resolvedConnection = await this.refreshConnection(connection, organizationId);
    }

    const decryptedToken = this.tokenEncryption.decrypt(resolvedConnection.accessToken);
    return {
      accessToken: decryptedToken,
      connectionId: resolvedConnection.id,
      cloudId: resolvedConnection.providerWorkspaceId, // cloudId is stored as providerWorkspaceId
    };
  }
}
