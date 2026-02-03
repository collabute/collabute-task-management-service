import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Logger,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import {
  CurrentUser,
  InternalAuthGuard,
  Public,
  type RequestUser,
} from '../common';
import { LinearApiService } from './linear-api.service';
import { LinearOAuthService } from './linear-oauth.service';
import { LinearSyncService } from './linear-sync.service';
import { LinearUserMatcherService } from './linear-user-matcher.service';
import {
  LinearOAuthCallbackSchema,
  SetDefaultTeamSchema,
  SyncTaskToLinearSchema,
  type LinearIssueSyncResult,
  type LinearOAuthCallbackInput,
  type LinearTeam,
  type LinearUser,
  type LinearUserMatchResult,
  type LinearWorkspaceStatus,
  type SetDefaultTeamInput,
  type SyncTaskToLinearInput,
} from './linear.types';

@Controller('linear')
@UseGuards(InternalAuthGuard)
export class LinearController {
  private readonly logger = new Logger(LinearController.name);

  constructor(
    private readonly oauthService: LinearOAuthService,
    private readonly apiService: LinearApiService,
    private readonly matcherService: LinearUserMatcherService,
    private readonly configService: ConfigService,
  ) {}

  @Get('oauth/install')
  initiateOAuth(@CurrentUser() user: RequestUser, @Res() res: Response): void {
    if (!this.oauthService.isConfigured())
      throw new BadRequestException('Linear integration is not configured');
    if (!user.organizationId)
      throw new BadRequestException('User must be part of an organization');
    this.logger.log(
      `Initiating Linear OAuth for org ${user.organizationId}, user ${user.id}`,
    );
    const url = this.oauthService.getInstallUrl(user.organizationId, user.id);
    res.redirect(url);
  }

  /** Returns OAuth URL as JSON (for desktop app) */
  @Get('auth-url')
  getAuthUrl(@CurrentUser() user: RequestUser): { url: string } {
    if (!this.oauthService.isConfigured())
      throw new BadRequestException('Linear integration is not configured');
    if (!user.organizationId)
      throw new BadRequestException('User must be part of an organization');
    this.logger.log(
      `Getting Linear OAuth URL for org ${user.organizationId}, user ${user.id}`,
    );
    const url = this.oauthService.getInstallUrl(user.organizationId, user.id);
    return { url };
  }

  @Public()
  @Get('oauth/callback')
  async handleCallback(
    @Query() query: LinearOAuthCallbackInput,
    @Res() res: Response,
  ): Promise<void> {
    const validated = LinearOAuthCallbackSchema.parse(query);
    if (!validated.state)
      throw new BadRequestException('Missing organization state');
    this.logger.log(
      `Handling Linear OAuth callback for org ${validated.state}`,
    );

    // APP_URL is the public gateway URL (e.g., http://localhost:3000)
    const gatewayUrl =
      this.configService.get<string>('APP_URL') ?? 'http://localhost:3000';

    try {
      await this.oauthService.handleCallback(validated.code, validated.state);
      this.logger.log(`Linear OAuth successful for org ${validated.state}`);
      res.redirect(
        `${gatewayUrl}/auth/oauth/complete?provider=linear&status=success`,
      );
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Linear OAuth failed: ${errorMessage}`);
      res.redirect(
        `${gatewayUrl}/auth/oauth/complete?provider=linear&status=error&error=${encodeURIComponent(errorMessage)}`,
      );
    }
  }

  @Get('status')
  async getStatus(
    @CurrentUser() user: RequestUser,
  ): Promise<LinearWorkspaceStatus> {
    if (!user.organizationId)
      throw new BadRequestException('User must be part of an organization');
    return this.oauthService.getWorkspaceStatus(user.organizationId);
  }

  @Post('disconnect')
  async disconnect(
    @CurrentUser() user: RequestUser,
  ): Promise<{ message: string }> {
    if (!user.organizationId)
      throw new BadRequestException('User must be part of an organization');
    this.logger.log(`Disconnecting Linear for org ${user.organizationId}`);
    await this.oauthService.disconnect(user.organizationId);
    this.apiService.clearCache(user.organizationId);
    return { message: 'Linear disconnected successfully' };
  }

  @Get('teams')
  async listTeams(@CurrentUser() user: RequestUser): Promise<LinearTeam[]> {
    if (!user.organizationId)
      throw new BadRequestException('User must be part of an organization');
    return this.apiService.listTeams(user.organizationId);
  }

  @Post('teams/sync')
  async syncTeams(@CurrentUser() user: RequestUser): Promise<LinearTeam[]> {
    if (!user.organizationId)
      throw new BadRequestException('User must be part of an organization');
    this.logger.log(`Syncing Linear teams for org ${user.organizationId}`);
    return this.apiService.syncTeams(user.organizationId);
  }

  @Post('teams/default')
  async setDefaultTeam(
    @CurrentUser() user: RequestUser,
    @Body() input: SetDefaultTeamInput,
  ): Promise<{ message: string }> {
    if (!user.organizationId)
      throw new BadRequestException('User must be part of an organization');
    const validated = SetDefaultTeamSchema.parse(input);
    const teams = await this.apiService.listTeams(user.organizationId);
    const team = teams.find((t) => t.id === validated.teamId);
    if (!team) throw new BadRequestException('Team not found');
    this.logger.log(`Setting default Linear team: ${team.name}`);
    await this.oauthService.setDefaultTeam(
      user.organizationId,
      team.id,
      team.name,
    );
    return { message: `Default team set to ${team.name}` };
  }

  @Post('sync-users')
  async syncUsers(
    @CurrentUser() user: RequestUser,
    @Body() input: SetDefaultTeamInput,
  ): Promise<LinearUserMatchResult[]> {
    if (!user.organizationId)
      throw new BadRequestException('User must be part of an organization');
    const validated = SetDefaultTeamSchema.parse(input);
    this.logger.log(`Syncing Linear users for org ${user.organizationId}`);
    return this.matcherService.syncAndMatchUsers(
      user.organizationId,
      validated.teamId,
    );
  }

  /** Returns team members for the default team (for assignee picker) */
  @Get('team-members')
  async getTeamMembers(
    @CurrentUser() user: RequestUser,
  ): Promise<LinearUser[]> {
    if (!user.organizationId)
      throw new BadRequestException('User must be part of an organization');
    const status = await this.oauthService.getWorkspaceStatus(
      user.organizationId,
    );
    if (!status.isConnected)
      throw new BadRequestException('Linear is not connected');
    if (!status.defaultTeamId)
      throw new BadRequestException('No default team configured');
    return this.apiService.listTeamMembers(
      user.organizationId,
      status.defaultTeamId,
    );
  }
}

@Controller('tasks/:taskId/linear')
@UseGuards(InternalAuthGuard)
export class TaskLinearController {
  private readonly logger = new Logger(TaskLinearController.name);

  constructor(private readonly syncService: LinearSyncService) {}

  @Post('sync')
  async syncToLinear(
    @Param('taskId') taskId: string,
    @CurrentUser() user: RequestUser,
    @Body() input: SyncTaskToLinearInput,
  ): Promise<LinearIssueSyncResult> {
    if (!user.organizationId)
      throw new BadRequestException('User must be part of an organization');
    const validated = SyncTaskToLinearSchema.parse(input);
    this.logger.log(`Syncing task ${taskId} to Linear`);
    return this.syncService.syncTaskToLinear(
      user.organizationId,
      taskId,
      validated.teamId,
    );
  }

  @Get('status')
  async getSyncStatus(
    @Param('taskId') taskId: string,
    @CurrentUser() user: RequestUser,
  ): Promise<LinearIssueSyncResult | { synced: false }> {
    if (!user.organizationId)
      throw new BadRequestException('User must be part of an organization');
    const status = await this.syncService.getSyncStatus(taskId);
    return status ?? { synced: false };
  }

  @Post('retry')
  async retrySync(
    @Param('taskId') taskId: string,
    @CurrentUser() user: RequestUser,
  ): Promise<LinearIssueSyncResult> {
    if (!user.organizationId)
      throw new BadRequestException('User must be part of an organization');
    this.logger.log(`Retrying Linear sync for task ${taskId}`);
    return this.syncService.retrySyncTask(user.organizationId, taskId);
  }
}
