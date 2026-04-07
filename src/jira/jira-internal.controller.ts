import {
  Body,
  Controller,
  Get,
  Headers,
  Logger,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { InternalServiceGuard } from '../common';
import { JiraApiService } from './jira-api.service';
import { JiraSyncService } from './jira-sync.service';
import type { JiraIssue } from './jira.types';

const CreateSubTaskSchema = z.object({
  parentIssueId: z.string().min(1),
  summary: z.string().min(1).max(500),
  description: z.string().max(10000).optional(),
  priorityName: z.string().optional(),
});

const UpdateIssueSchema = z.object({
  summary: z.string().min(1).max(500).optional(),
  description: z.string().max(10000).optional(),
  priorityName: z.string().optional(),
  addComment: z.string().max(10000).optional(),
});

interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
}

interface IssueResponse {
  success: boolean;
  issue?: {
    id: string;
    key: string;
    summary: string;
    description?: unknown;
    url?: string;
    priority?: string;
    status?: string;
  };
  error?: string;
}

/**
 * Internal API endpoints for Jira operations.
 * Called by other services (meeting-service) for agent tools.
 * Protected by internal service key authentication.
 */
@Controller('internal/jira')
@UseGuards(InternalServiceGuard)
export class JiraInternalController {
  private readonly logger = new Logger(JiraInternalController.name);

  constructor(
    private readonly apiService: JiraApiService,
    private readonly syncService: JiraSyncService,
  ) {}

  @Post('sub-tasks')
  async createSubTask(
    @Headers('x-organization-id') organizationId: string,
    @Body() body: unknown,
  ): Promise<IssueResponse> {
    if (!organizationId) {
      return { success: false, error: 'Organization ID required' };
    }

    const validated = CreateSubTaskSchema.safeParse(body);
    if (!validated.success) {
      return {
        success: false,
        error: validated.error.issues[0]?.message ?? 'Invalid request',
      };
    }

    try {
      // Fetch parent to get its project
      const parent = await this.apiService.getIssue(organizationId, validated.data.parentIssueId);
      if (!parent) {
        return { success: false, error: 'Parent issue not found' };
      }

      const projectId = parent.fields.project?.id;
      if (!projectId) {
        return { success: false, error: 'Could not determine project from parent issue' };
      }

      const issue = await this.apiService.createIssue(organizationId, {
        summary: validated.data.summary,
        description: validated.data.description,
        priorityName: validated.data.priorityName,
        parentId: validated.data.parentIssueId,
        projectId,
      });

      const url = await this.apiService.getIssueUrl(organizationId, issue.key);

      return {
        success: true,
        issue: {
          id: issue.id,
          key: issue.key,
          summary: issue.fields.summary,
          url: url ?? undefined,
          priority: issue.fields.priority?.name,
          status: issue.fields.status?.name,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to create Jira sub-task: ${message}`);
      return { success: false, error: message };
    }
  }

  @Get('issues/:issueId/context')
  async getIssueContext(
    @Headers('x-organization-id') organizationId: string,
    @Param('issueId') issueId: string,
  ): Promise<{
    success: boolean;
    issue?: Record<string, unknown>;
    subIssues?: Record<string, unknown>[];
    parentIssue?: Record<string, unknown> | null;
    relatedMeetings?: never[];
    error?: string;
  }> {
    if (!organizationId) {
      return { success: false, error: 'Organization ID required' };
    }

    try {
      const issue = await this.apiService.getIssue(organizationId, issueId);
      if (!issue) {
        return { success: false, error: 'Issue not found' };
      }

      // Resolve site URL once for all issues
      const siteUrl = await this.apiService.getSiteUrl(organizationId);

      const buildUrl = (key: string) =>
        siteUrl ? `${siteUrl}/browse/${key}` : undefined;

      const formatIssue = (i: JiraIssue) => ({
        id: i.id,
        key: i.key,
        summary: i.fields.summary,
        description: i.fields.description,
        priority: i.fields.priority?.name,
        status: i.fields.status?.name,
        url: buildUrl(i.key),
      });

      // Fetch parent if exists
      let parentIssue: Record<string, unknown> | null = null;
      if (issue.fields.parent) {
        const parent = await this.apiService.getIssue(organizationId, issue.fields.parent.id);
        if (parent) {
          parentIssue = formatIssue(parent);
        }
      }

      // Fetch sub-tasks
      const subTasks = await this.apiService.getSubTasks(organizationId, issue.key);
      const subIssues = subTasks.map((st) => formatIssue(st));

      return {
        success: true,
        issue: formatIssue(issue),
        subIssues,
        parentIssue,
        relatedMeetings: [],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to get Jira issue context: ${message}`);
      return { success: false, error: message };
    }
  }

  @Patch('issues/:issueId')
  async updateIssue(
    @Headers('x-organization-id') organizationId: string,
    @Param('issueId') issueId: string,
    @Body() body: unknown,
  ): Promise<IssueResponse> {
    if (!organizationId) {
      return { success: false, error: 'Organization ID required' };
    }

    const validated = UpdateIssueSchema.safeParse(body);
    if (!validated.success) {
      return {
        success: false,
        error: validated.error.issues[0]?.message ?? 'Invalid request',
      };
    }

    try {
      if (validated.data.addComment) {
        await this.apiService.addComment(organizationId, issueId, validated.data.addComment);
      }

      const hasUpdates =
        validated.data.summary ||
        validated.data.description ||
        validated.data.priorityName;

      let issue: JiraIssue | null = null;

      if (hasUpdates) {
        issue = await this.apiService.updateIssue(organizationId, issueId, {
          summary: validated.data.summary,
          description: validated.data.description,
          priorityName: validated.data.priorityName,
        });
      } else {
        issue = await this.apiService.getIssue(organizationId, issueId);
      }

      if (!issue) {
        return { success: false, error: 'Issue not found' };
      }

      const url = await this.apiService.getIssueUrl(organizationId, issue.key);

      return {
        success: true,
        issue: {
          id: issue.id,
          key: issue.key,
          summary: issue.fields.summary,
          description: issue.fields.description,
          url: url ?? undefined,
          priority: issue.fields.priority?.name,
          status: issue.fields.status?.name,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to update Jira issue ${issueId}: ${message}`);
      return { success: false, error: message };
    }
  }

  @Get('issues/:issueId')
  async getIssue(
    @Headers('x-organization-id') organizationId: string,
    @Param('issueId') issueId: string,
  ): Promise<IssueResponse> {
    if (!organizationId) {
      return { success: false, error: 'Organization ID required' };
    }

    try {
      const issue = await this.apiService.getIssue(organizationId, issueId);
      if (!issue) {
        return { success: false, error: 'Issue not found' };
      }

      const issueUrl = await this.apiService.getIssueUrl(organizationId, issue.key);

      return {
        success: true,
        issue: {
          id: issue.id,
          key: issue.key,
          summary: issue.fields.summary,
          description: issue.fields.description,
          url: issueUrl ?? undefined,
          priority: issue.fields.priority?.name,
          status: issue.fields.status?.name,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to get Jira issue: ${message}`);
      return { success: false, error: message };
    }
  }

  @Get('status')
  async getStatus(
    @Headers('x-organization-id') organizationId: string,
  ): Promise<ApiResponse<{ isConnected: boolean }>> {
    if (!organizationId) {
      return { success: false, error: 'Organization ID required' };
    }

    try {
      const status = await this.apiService.getWorkspaceStatus(organizationId);
      return { success: true, data: { isConnected: status.isConnected } };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      return { success: false, error: message };
    }
  }

  @Post('cleanup')
  async cleanup(
    @Headers('x-organization-id') organizationId: string,
  ): Promise<ApiResponse<{ cleaned: boolean }>> {
    if (!organizationId) {
      return { success: false, error: 'Organization ID required' };
    }

    try {
      await this.syncService.cleanupOrganizationData(organizationId);
      return { success: true, data: { cleaned: true } };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to clean up Jira data: ${message}`);
      return { success: false, error: message };
    }
  }
}
