import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Logger,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser, InternalAuthGuard, type RequestUser } from '../common';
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
@Controller('linear')
@UseGuards(InternalAuthGuard)
export class LinearController {
  private readonly logger = new Logger(LinearController.name);

  constructor(
    private readonly apiService: LinearApiService,
    private readonly matcherService: LinearUserMatcherService,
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
