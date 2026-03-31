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
import type { Response } from 'express';
import { CurrentUser, InternalAuthGuard, type RequestUser } from '../common';
import { LinearTokenService } from '../common/services/linear-token.service';
import { RequirePermissions, Permission } from '../common/guards/permissions.guard';
import { LinearApiService } from './linear-api.service';
import { LinearSyncService } from './linear-sync.service';
import { LinearUserMatcherService } from './linear-user-matcher.service';
import {
  SetDefaultTeamSchema,
  SyncTaskToLinearSchema,
  type LinearIssueSyncResult,
  type LinearTeam,
  type LinearUser,
  type LinearUserMatchResult,
  type SetDefaultTeamInput,
  type SyncTaskToLinearInput,
} from './linear.types';

/**
 * Linear Controller
 *
 * Handles Linear API operations that require access to the task-service database.
 * OAuth is now handled by the gateway - this controller only handles:
 * - Team management (list, sync, set default)
 * - User syncing
 * - Team members listing
 *
 * OAuth endpoints have been moved to the gateway's LinearController.
 */
const MAX_IMAGE_PROXY_SIZE = 10 * 1024 * 1024;

@Controller('linear')
@UseGuards(InternalAuthGuard)
export class LinearController {
  private readonly logger = new Logger(LinearController.name);

  constructor(
    private readonly apiService: LinearApiService,
    private readonly matcherService: LinearUserMatcherService,
    private readonly linearTokenService: LinearTokenService,
  ) {}

  @Get('teams')
  @RequirePermissions(Permission.INTEGRATION_VIEW)
  async listTeams(@CurrentUser() user: RequestUser): Promise<LinearTeam[]> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    return this.apiService.listTeams(user.organizationId);
  }

  @Post('teams/sync')
  @RequirePermissions(Permission.INTEGRATION_CONFIGURE)
  async syncTeams(@CurrentUser() user: RequestUser): Promise<LinearTeam[]> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    this.logger.log(`Syncing Linear teams for org ${user.organizationId}`);
    return this.apiService.syncTeams(user.organizationId);
  }

  @Post('teams/default')
  @RequirePermissions(Permission.INTEGRATION_CONFIGURE)
  async setDefaultTeam(
    @CurrentUser() user: RequestUser,
    @Body() input: SetDefaultTeamInput,
  ): Promise<{ message: string }> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    const validated = SetDefaultTeamSchema.parse(input);
    const teams = await this.apiService.listTeams(user.organizationId);
    const team = teams.find((t) => t.id === validated.teamId);
    if (!team) throw new BadRequestException('Team not found');
    this.logger.log(`Setting default Linear team: ${team.name}`);
    await this.apiService.setDefaultTeam(user.organizationId, team.id, team.name);
    return { message: `Default team set to ${team.name}` };
  }

  @Post('sync-users')
  async syncUsers(
    @CurrentUser() user: RequestUser,
    @Body() input: SetDefaultTeamInput,
  ): Promise<LinearUserMatchResult[]> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    const validated = SetDefaultTeamSchema.parse(input);
    this.logger.log(`Syncing Linear users for org ${user.organizationId}`);
    return this.matcherService.syncAndMatchUsers(user.organizationId, validated.teamId);
  }

  /** Proxy authenticated image requests to uploads.linear.app */
  @Get('image-proxy')
  @RequirePermissions(Permission.INTEGRATION_VIEW)
  async proxyImage(
    @CurrentUser() user: RequestUser,
    @Query('url') url: string,
    @Res() res: Response,
  ): Promise<void> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }

    try {
      const parsed = new URL(url || '');
      if (parsed.hostname !== 'uploads.linear.app' || parsed.protocol !== 'https:') {
        throw new BadRequestException('Only uploads.linear.app URLs are allowed');
      }
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException('Invalid URL');
    }

    const { accessToken } = await this.linearTokenService.getValidToken(user.organizationId);

    const upstream = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!upstream.ok) {
      res.status(upstream.status).json({ error: 'Failed to fetch image' });
      return;
    }

    const contentLength = Number(upstream.headers.get('content-length') || '0');
    if (contentLength > MAX_IMAGE_PROXY_SIZE) {
      res.status(413).json({ error: 'Image too large' });
      return;
    }

    const contentType = upstream.headers.get('content-type') ?? 'application/octet-stream';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, max-age=3600');

    const buffer = Buffer.from(await upstream.arrayBuffer());
    if (buffer.byteLength > MAX_IMAGE_PROXY_SIZE) {
      res.status(413).json({ error: 'Image too large' });
      return;
    }
    res.send(buffer);
  }

  /** Returns team members for the default team (for assignee picker) */
  @Get('team-members')
  async getTeamMembers(@CurrentUser() user: RequestUser): Promise<LinearUser[]> {
    if (!user.organizationId) {
      throw new BadRequestException({
        code: 'ORGANIZATION_REQUIRED',
        message: 'User must be part of an organization',
      });
    }
    const status = await this.apiService.getWorkspaceStatus(user.organizationId);
    if (!status.isConnected) {
      throw new BadRequestException({
        code: 'LINEAR_NOT_CONNECTED',
        message: 'Linear is not connected. Reconnect Linear in Settings > Integrations.',
      });
    }
    if (!status.defaultTeamId) {
      throw new BadRequestException({
        code: 'LINEAR_DEFAULT_TEAM_REQUIRED',
        message:
          'No default Linear team configured. Choose a default team in Settings > Integrations.',
      });
    }
    return this.apiService.listTeamMembers(user.organizationId, status.defaultTeamId);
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
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    const validated = SyncTaskToLinearSchema.parse(input);
    this.logger.log(`Syncing task ${taskId} to Linear`);
    return this.syncService.syncTaskToLinear(user.organizationId, taskId, validated.teamId);
  }

  @Get('status')
  async getSyncStatus(
    @Param('taskId') taskId: string,
    @CurrentUser() user: RequestUser,
  ): Promise<LinearIssueSyncResult | { synced: false }> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    const status = await this.syncService.getSyncStatus(taskId);
    return status ?? { synced: false };
  }

  @Post('retry')
  async retrySync(
    @Param('taskId') taskId: string,
    @CurrentUser() user: RequestUser,
  ): Promise<LinearIssueSyncResult> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    this.logger.log(`Retrying Linear sync for task ${taskId}`);
    return this.syncService.retrySyncTask(user.organizationId, taskId);
  }
}
