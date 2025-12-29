import { BadRequestException, Body, Controller, Get, Logger, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { CurrentUser, InternalAuthGuard, Public, type RequestUser } from '../common';
import { LinearApiService } from './linear-api.service';
import { LinearOAuthService } from './linear-oauth.service';
import { LinearSyncService } from './linear-sync.service';
import { LinearUserMatcherService } from './linear-user-matcher.service';
import { LinearOAuthCallbackSchema, SetDefaultTeamSchema, SyncTaskToLinearSchema, type LinearIssueSyncResult, type LinearOAuthCallbackInput, type LinearTeam, type LinearUserMatchResult, type LinearWorkspaceStatus, type SetDefaultTeamInput, type SyncTaskToLinearInput } from './linear.types';

@Controller('api/linear')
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
    if (!this.oauthService.isConfigured()) throw new BadRequestException('Linear integration is not configured');
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    this.logger.log(`Initiating Linear OAuth for org ${user.organizationId}`);
    const url = this.oauthService.getInstallUrl(user.organizationId);
    res.redirect(url);
  }

  @Public()
  @Get('oauth/callback')
  async handleCallback(@Query() query: LinearOAuthCallbackInput, @Res() res: Response): Promise<void> {
    const validated = LinearOAuthCallbackSchema.parse(query);
    if (!validated.state) throw new BadRequestException('Missing organization state');
    this.logger.log(`Handling Linear OAuth callback for org ${validated.state}`);
    await this.oauthService.handleCallback(validated.code, validated.state);
    const frontendUrl = this.configService.get<string>('FRONTEND_URL');
    res.redirect(`${frontendUrl}/settings/integrations?linear=connected`);
  }

  @Get('status')
  async getStatus(@CurrentUser() user: RequestUser): Promise<LinearWorkspaceStatus> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    return this.oauthService.getWorkspaceStatus(user.organizationId);
  }

  @Post('disconnect')
  async disconnect(@CurrentUser() user: RequestUser): Promise<{ message: string }> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    this.logger.log(`Disconnecting Linear for org ${user.organizationId}`);
    await this.oauthService.disconnect(user.organizationId);
    this.apiService.clearCache(user.organizationId);
    return { message: 'Linear disconnected successfully' };
  }

  @Get('teams')
  async listTeams(@CurrentUser() user: RequestUser): Promise<LinearTeam[]> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    return this.apiService.listTeams(user.organizationId);
  }

  @Post('teams/sync')
  async syncTeams(@CurrentUser() user: RequestUser): Promise<LinearTeam[]> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    this.logger.log(`Syncing Linear teams for org ${user.organizationId}`);
    return this.apiService.syncTeams(user.organizationId);
  }

  @Post('teams/default')
  async setDefaultTeam(@CurrentUser() user: RequestUser, @Body() input: SetDefaultTeamInput): Promise<{ message: string }> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    const validated = SetDefaultTeamSchema.parse(input);
    const teams = await this.apiService.listTeams(user.organizationId);
    const team = teams.find((t) => t.id === validated.teamId);
    if (!team) throw new BadRequestException('Team not found');
    this.logger.log(`Setting default Linear team: ${team.name}`);
    await this.oauthService.setDefaultTeam(user.organizationId, team.id, team.name);
    return { message: `Default team set to ${team.name}` };
  }

  @Post('sync-users')
  async syncUsers(@CurrentUser() user: RequestUser, @Body() input: SetDefaultTeamInput): Promise<LinearUserMatchResult[]> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    const validated = SetDefaultTeamSchema.parse(input);
    this.logger.log(`Syncing Linear users for org ${user.organizationId}`);
    return this.matcherService.syncAndMatchUsers(user.organizationId, validated.teamId);
  }
}

@Controller('api/tasks/:taskId/linear')
@UseGuards(InternalAuthGuard)
export class TaskLinearController {
  private readonly logger = new Logger(TaskLinearController.name);

  constructor(private readonly syncService: LinearSyncService) {}

  @Post('sync')
  async syncToLinear(@Param('taskId') taskId: string, @CurrentUser() user: RequestUser, @Body() input: SyncTaskToLinearInput): Promise<LinearIssueSyncResult> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    const validated = SyncTaskToLinearSchema.parse(input);
    this.logger.log(`Syncing task ${taskId} to Linear`);
    return this.syncService.syncTaskToLinear(user.organizationId, taskId, validated.teamId);
  }

  @Get('status')
  async getSyncStatus(@Param('taskId') taskId: string, @CurrentUser() user: RequestUser): Promise<LinearIssueSyncResult | { synced: false }> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    const status = await this.syncService.getSyncStatus(taskId);
    return status ?? { synced: false };
  }

  @Post('retry')
  async retrySync(@Param('taskId') taskId: string, @CurrentUser() user: RequestUser): Promise<LinearIssueSyncResult> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    this.logger.log(`Retrying Linear sync for task ${taskId}`);
    return this.syncService.retrySyncTask(user.organizationId, taskId);
  }
}
