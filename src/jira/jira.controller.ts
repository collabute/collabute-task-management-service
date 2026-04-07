import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Logger,
  Post,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser, InternalAuthGuard, type RequestUser } from '../common';
import { JiraTokenService } from '../common/services/jira-token.service';
import { RequirePermissions, Permission } from '../common/guards/permissions.guard';
import { JiraApiService } from './jira-api.service';
import { JiraUserMatcherService } from './jira-user-matcher.service';
import {
  SetDefaultProjectSchema,
  type JiraProject,
  type JiraUser,
  type JiraUserMatchResult,
  type SetDefaultProjectInput,
} from './jira.types';

/**
 * Jira Controller
 *
 * Handles Jira API operations that require access to the task-service database.
 * OAuth is handled by the gateway - this controller only handles:
 * - Project management (list, sync, set default)
 * - User syncing
 * - Project members listing
 */
@Controller('jira')
@UseGuards(InternalAuthGuard)
export class JiraController {
  private readonly logger = new Logger(JiraController.name);

  constructor(
    private readonly apiService: JiraApiService,
    private readonly matcherService: JiraUserMatcherService,
    private readonly jiraTokenService: JiraTokenService,
  ) {}

  @Get('projects')
  @RequirePermissions(Permission.INTEGRATION_VIEW)
  async listProjects(@CurrentUser() user: RequestUser): Promise<JiraProject[]> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    return this.apiService.listProjects(user.organizationId);
  }

  @Post('projects/sync')
  @RequirePermissions(Permission.INTEGRATION_CONFIGURE)
  async syncProjects(@CurrentUser() user: RequestUser): Promise<JiraProject[]> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    this.logger.log(`Syncing Jira projects for org ${user.organizationId}`);
    return this.apiService.syncProjects(user.organizationId);
  }

  @Post('default-project')
  @RequirePermissions(Permission.INTEGRATION_CONFIGURE)
  async setDefaultProject(
    @CurrentUser() user: RequestUser,
    @Body() input: SetDefaultProjectInput,
  ): Promise<{ message: string }> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    const validated = SetDefaultProjectSchema.parse(input);
    const projects = await this.apiService.listProjects(user.organizationId);
    const project = projects.find((p) => p.id === validated.projectId);
    if (!project) throw new BadRequestException('Project not found');
    this.logger.log(`Setting default Jira project: ${project.name}`);
    await this.apiService.setDefaultProject(user.organizationId, project.id, project.name, project.key);
    return { message: `Default project set to ${project.name}` };
  }

  @Post('sync-users')
  @RequirePermissions(Permission.INTEGRATION_CONFIGURE)
  async syncUsers(
    @CurrentUser() user: RequestUser,
    @Body() input: SetDefaultProjectInput,
  ): Promise<JiraUserMatchResult[]> {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    const validated = SetDefaultProjectSchema.parse(input);
    this.logger.log(`Syncing Jira users for org ${user.organizationId}`);
    // Get project key for the selected project
    const projects = await this.apiService.listProjects(user.organizationId);
    const project = projects.find((p) => p.id === validated.projectId);
    if (!project) throw new BadRequestException('Project not found');
    return this.matcherService.syncAndMatchUsers(user.organizationId, project.key);
  }

  @Get('members')
  @RequirePermissions(Permission.INTEGRATION_VIEW)
  async getProjectMembers(@CurrentUser() user: RequestUser): Promise<JiraUser[]> {
    if (!user.organizationId) {
      throw new BadRequestException({
        code: 'ORGANIZATION_REQUIRED',
        message: 'User must be part of an organization',
      });
    }
    const status = await this.apiService.getWorkspaceStatus(user.organizationId);
    if (!status.isConnected) {
      throw new BadRequestException({
        code: 'JIRA_NOT_CONNECTED',
        message: 'Jira is not connected. Reconnect Jira in Settings > Integrations.',
      });
    }
    if (!status.defaultProjectId) {
      throw new BadRequestException({
        code: 'JIRA_DEFAULT_PROJECT_REQUIRED',
        message:
          'No default Jira project configured. Choose a default project in Settings > Integrations.',
      });
    }
    // Get project key from project ID
    const projects = await this.apiService.listProjects(user.organizationId);
    const project = projects.find((p) => p.id === status.defaultProjectId);
    if (!project) {
      throw new BadRequestException({
        code: 'JIRA_PROJECT_NOT_FOUND',
        message: 'Default Jira project not found.',
      });
    }
    return this.apiService.listProjectMembers(user.organizationId, project.key);
  }

  @Get('status')
  @RequirePermissions(Permission.INTEGRATION_VIEW)
  async getStatus(@CurrentUser() user: RequestUser) {
    if (!user.organizationId) throw new BadRequestException('User must be part of an organization');
    return this.apiService.getWorkspaceStatus(user.organizationId);
  }
}
