import { BadRequestException, Injectable } from '@nestjs/common';
import { LinearApiService } from '../linear/linear-api.service';
import { LinearUserMatcherService } from '../linear/linear-user-matcher.service';
import { isLinearReconnectRequiredError } from '../common/utils/linear-reconnect-error';
import type { LinearTeamMember } from './suggestion.types';

@Injectable()
export class LinearTeamRosterLoader {
  constructor(
    private readonly linearApi: LinearApiService,
    private readonly linearUserMatcher: LinearUserMatcherService,
  ) {}

  async loadDefaultTeamRoster(organizationId: string): Promise<LinearTeamMember[]> {
    try {
      const status = await this.linearApi.getWorkspaceStatus(organizationId);
      if (!status.isConnected) {
        throw new BadRequestException(
          'Linear is not connected. Reconnect Linear in Settings before changing assignees.',
        );
      }

      if (!status.defaultTeamId) {
        throw new BadRequestException(
          'No default Linear team is configured. Choose a default team in Settings before changing assignees.',
        );
      }

      const members = await this.linearApi.listTeamMembers(
        organizationId,
        status.defaultTeamId,
      );

      return members
        .filter((member) => member.active !== false)
        .map((member) => ({
          linearUserId: member.id,
          displayName: member.displayName ?? member.name,
          email: member.email,
        }));
    } catch (error) {
      if (!isLinearReconnectRequiredError(error)) {
        throw error;
      }

      return this.linearUserMatcher.listCachedOrgLinearUsers(organizationId);
    }
  }

  findRosterMember(
    roster: LinearTeamMember[],
    linearUserId: string,
  ): LinearTeamMember | undefined {
    return roster.find((member) => member.linearUserId === linearUserId);
  }
}
