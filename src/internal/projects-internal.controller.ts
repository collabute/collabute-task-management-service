import { Controller, Get, Headers, Logger, Param, UseGuards } from '@nestjs/common';
import { InternalServiceGuard } from '../common';
import { LinearApiService } from '../linear/linear-api.service';

export interface ProjectSprintSummary {
  name: string;
  daysRemaining: number;
  openIssueCount: number;
  inProgressCount: number;
  endsAt: string | null;
  sprintStatus: string;
  sprintDetail: string;
}

@Controller('internal/projects')
@UseGuards(InternalServiceGuard)
export class ProjectsInternalController {
  private readonly logger = new Logger(ProjectsInternalController.name);

  constructor(private readonly linearApi: LinearApiService) {}

  @Get(':projectId/sprint-summary')
  async getSprintSummary(
    @Headers('x-organization-id') organizationId: string,
    @Param('projectId') projectId: string,
    @Headers('x-provider-type') providerType?: string,
  ): Promise<ProjectSprintSummary> {
    const normalizedProvider = (providerType ?? 'LINEAR').toUpperCase();
    if (normalizedProvider === 'JIRA') {
      return {
        name: 'Active sprint',
        daysRemaining: 0,
        openIssueCount: 0,
        inProgressCount: 0,
        endsAt: null,
        sprintStatus: 'Active sprint',
        sprintDetail: 'Sprint details unavailable for Jira',
      };
    }

    try {
      const sprint = await this.linearApi.getActiveSprint(organizationId, projectId);
      if (!sprint) {
        return {
          name: 'No active cycle',
          daysRemaining: 0,
          openIssueCount: 0,
          inProgressCount: 0,
          endsAt: null,
          sprintStatus: 'No active sprint',
          sprintDetail: 'No active cycle configured for this team',
        };
      }

      const now = new Date();
      const endDate = new Date(sprint.endsAt);
      const daysRemaining = Math.max(
        0,
        Math.ceil((endDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)),
      );
      const openIssueCount = sprint.openIssueCount ?? 0;
      const inProgressCount = sprint.inProgressCount ?? 0;
      const endsLabel = endDate.toLocaleDateString('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
      });

      const sprintStatus =
        daysRemaining === 0
          ? `${sprint.name} · ends today`
          : `${sprint.name} · ${daysRemaining} ${daysRemaining === 1 ? 'day' : 'days'} left`;

      const sprintDetail = `${openIssueCount} open · ${inProgressCount} in progress · ends ${endsLabel}`;

      return {
        name: sprint.name,
        daysRemaining,
        openIssueCount,
        inProgressCount,
        endsAt: sprint.endsAt,
        sprintStatus,
        sprintDetail,
      };
    } catch (error) {
      this.logger.debug(
        `Sprint summary failed for project ${projectId}: ${
          error instanceof Error ? error.message : 'Unknown'
        }`,
      );
      return {
        name: 'Sprint unavailable',
        daysRemaining: 0,
        openIssueCount: 0,
        inProgressCount: 0,
        endsAt: null,
        sprintStatus: 'Sprint status unavailable',
        sprintDetail: 'Could not load sprint data from Linear',
      };
    }
  }
}
