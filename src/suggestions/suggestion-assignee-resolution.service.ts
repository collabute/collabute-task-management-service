import { BadRequestException, Injectable } from '@nestjs/common';
import { isLinearReconnectRequiredError } from '../common/utils/linear-reconnect-error';
import { LinearUserMatcherService } from '../linear/linear-user-matcher.service';
import { LinearTeamRosterLoader } from './linear-team-roster.loader';
import type { LinearTeamMember } from './suggestion.types';

export type ResolvedModifyAssignee = {
  linearUserId: string;
  displayName: string;
  platformUserId: string | null;
};

@Injectable()
export class SuggestionAssigneeResolutionService {
  constructor(
    private readonly linearUserMatcher: LinearUserMatcherService,
    private readonly rosterLoader: LinearTeamRosterLoader,
  ) {}

  async resolveSelfAssignee(
    organizationId: string,
    userId: string,
  ): Promise<ResolvedModifyAssignee> {
    const cachedIdentity = await this.linearUserMatcher.findCachedLinearIdentityByPlatformUser(
      organizationId,
      userId,
    );
    try {
      const roster = await this.rosterLoader.loadDefaultTeamRoster(organizationId);
      if (!cachedIdentity) {
        throw new BadRequestException(
          'Your account is not matched to a Linear user yet. Sync Linear users in Settings first.',
        );
      }

      const member = roster.find(
        (item) => item.linearUserId === cachedIdentity.linearUserId,
      );
      if (!member) {
        throw new BadRequestException(
          'Your Linear user is not available in the default team for assignee suggestions.',
        );
      }

      return {
        linearUserId: member.linearUserId,
        displayName: member.displayName,
        platformUserId: userId,
      };
    } catch (error) {
      if (!isLinearReconnectRequiredError(error) || !cachedIdentity) {
        throw error;
      }

      return {
        linearUserId: cachedIdentity.linearUserId,
        displayName: cachedIdentity.displayName,
        platformUserId: userId,
      };
    }
  }

  async resolveRosterAssignee(
    organizationId: string,
    roster: LinearTeamMember[],
    linearUserId: string,
  ): Promise<ResolvedModifyAssignee> {
    const member = this.rosterLoader.findRosterMember(roster, linearUserId);
    if (!member) {
      throw new BadRequestException(
        `Assignee id "${linearUserId}" is not on your Linear default team roster.`,
      );
    }

    const platformUserId = await this.linearUserMatcher.findPlatformUserByLinearUser(
      organizationId,
      member.linearUserId,
    );

    return {
      linearUserId: member.linearUserId,
      displayName: member.displayName,
      platformUserId: platformUserId ?? member.platformUserId ?? null,
    };
  }
}
