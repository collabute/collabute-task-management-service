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
import { LinearApiService } from './linear-api.service';
import { LinearSyncService } from './linear-sync.service';
import type { LinearIssue } from './linear.types';

// Request schemas
const CreateSubIssueSchema = z.object({
  parentIssueId: z.string().min(1),
  title: z.string().min(1).max(500),
  description: z.string().max(10000).optional(),
  priority: z.number().min(0).max(4).optional(),
});

const UpdateIssueSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  description: z.string().max(10000).optional(),
  stateId: z.string().optional(),
  priority: z.number().min(0).max(4).optional(),
  addComment: z.string().max(10000).optional(),
});

// Response types
interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
}

interface IssueResponse {
  success: boolean;
  issue?: {
    id: string;
    identifier: string;
    title: string;
    description?: string;
    url: string;
    priority?: number;
    state?: string;
  };
  error?: string;
}

interface IssueContextResponse {
  success: boolean;
  issue?: LinearIssue;
  subIssues?: LinearIssue[];
  parentIssue?: LinearIssue | null;
  relatedMeetings?: Array<{
    id: string;
    title: string;
    date: string;
    summary?: string;
  }>;
  error?: string;
}

/**
 * Internal API endpoints for Linear operations.
 * Called by other services (meeting-service) for agent tools.
 * Protected by internal service key authentication.
 *
 * Note: OAuth is now handled by the gateway. This controller
 * only handles Linear API operations and status checks.
 */
@Controller('internal/linear')
@UseGuards(InternalServiceGuard)
export class LinearInternalController {
  private readonly logger = new Logger(LinearInternalController.name);

  constructor(
    private readonly apiService: LinearApiService,
    private readonly syncService: LinearSyncService,
  ) {}

  /**
   * Create a sub-issue under a parent issue.
   * POST /internal/linear/sub-issues
   */
  @Post('sub-issues')
  async createSubIssue(
    @Headers('x-organization-id') organizationId: string,
    @Body() body: unknown,
  ): Promise<IssueResponse> {
    if (!organizationId) {
      return { success: false, error: 'Organization ID required' };
    }

    const validated = CreateSubIssueSchema.safeParse(body);
    if (!validated.success) {
      return {
        success: false,
        error: validated.error.issues[0]?.message ?? 'Invalid request',
      };
    }

    try {
      const issue = await this.apiService.createSubIssue(
        organizationId,
        validated.data.parentIssueId,
        {
          title: validated.data.title,
          description: validated.data.description,
          priority: validated.data.priority,
        },
      );

      return {
        success: true,
        issue: {
          id: issue.id,
          identifier: issue.identifier,
          title: issue.title,
          description: issue.description,
          url: issue.url,
          priority: issue.priority,
          state: issue.state?.name,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to create sub-issue: ${message}`);
      return { success: false, error: message };
    }
  }

  /**
   * Update an existing issue.
   * PATCH /internal/linear/issues/:issueId
   */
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
      // If there's a comment to add, do that first
      if (validated.data.addComment) {
        await this.apiService.addComment(
          organizationId,
          issueId,
          validated.data.addComment,
        );
      }

      // Update issue fields if any provided
      const hasUpdates =
        validated.data.title ||
        validated.data.description ||
        validated.data.priority !== undefined ||
        validated.data.stateId;

      let issue: LinearIssue | null = null;

      if (hasUpdates) {
        issue = await this.apiService.updateIssue(organizationId, issueId, {
          title: validated.data.title,
          description: validated.data.description,
          priority: validated.data.priority,
          stateId: validated.data.stateId,
        });
      } else {
        // Just fetch current issue state
        issue = await this.apiService.getIssue(organizationId, issueId);
      }

      if (!issue) {
        return { success: false, error: 'Issue not found' };
      }

      return {
        success: true,
        issue: {
          id: issue.id,
          identifier: issue.identifier,
          title: issue.title,
          description: issue.description,
          url: issue.url,
          priority: issue.priority,
          state: issue.state?.name,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to update issue ${issueId}: ${message}`);
      return { success: false, error: message };
    }
  }

  /**
   * Get issue with full context (sub-issues, parent, related meetings).
   * GET /internal/linear/issues/:issueId/context
   */
  @Get('issues/:issueId/context')
  async getIssueContext(
    @Headers('x-organization-id') organizationId: string,
    @Param('issueId') issueId: string,
  ): Promise<IssueContextResponse> {
    if (!organizationId) {
      return { success: false, error: 'Organization ID required' };
    }

    try {
      const context = await this.apiService.getIssueWithContext(
        organizationId,
        issueId,
      );

      if (!context) {
        return { success: false, error: 'Issue not found' };
      }

      // TODO: Add related meetings lookup from meeting service
      // For now, return issue context without meetings

      return {
        success: true,
        issue: context.issue,
        subIssues: context.subIssues,
        parentIssue: context.parentIssue,
        relatedMeetings: [], // Would be populated by cross-service call
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to get issue context: ${message}`);
      return { success: false, error: message };
    }
  }

  /**
   * Get issue by ID.
   * GET /internal/linear/issues/:issueId
   */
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

      return {
        success: true,
        issue: {
          id: issue.id,
          identifier: issue.identifier,
          title: issue.title,
          description: issue.description,
          url: issue.url,
          priority: issue.priority,
          state: issue.state?.name,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to get issue: ${message}`);
      return { success: false, error: message };
    }
  }

  /**
   * Check Linear connection status.
   * GET /internal/linear/status
   */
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

  /**
   * Clean up all Linear-related cached data for an organization.
   * Called by gateway when Linear workspace is disconnected.
   * POST /internal/linear/cleanup
   */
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
      this.logger.error(`Failed to clean up Linear data: ${message}`);
      return { success: false, error: message };
    }
  }
}
