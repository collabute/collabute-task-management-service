import { Injectable, Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DrizzleService, linearIdentities, linearWorkspaces, users, members } from '../database';
import { LinearApiService } from './linear-api.service';
import type { LinearUserMatchResult } from './linear.types';
import type { LinearTeamMember } from '../suggestions/suggestion.types';

@Injectable()
export class LinearUserMatcherService {
  private readonly logger = new Logger(LinearUserMatcherService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly linearApi: LinearApiService,
  ) {}

  async syncAndMatchUsers(
    organizationId: string,
    teamId: string,
  ): Promise<LinearUserMatchResult[]> {
    const [workspace] = await this.drizzle.db
      .select()
      .from(linearWorkspaces)
      .where(eq(linearWorkspaces.organizationId, organizationId))
      .limit(1);
    if (!workspace) throw new Error('No Linear workspace connected');

    const linearUsers = await this.linearApi.listTeamMembers(organizationId, teamId);
    const platformUsers = await this.drizzle.db
      .select({ id: users.id, email: users.email, name: users.name })
      .from(users)
      .innerJoin(members, eq(users.id, members.userId))
      .where(eq(members.organizationId, organizationId));

    const results: LinearUserMatchResult[] = [];

    for (const linearUser of linearUsers) {
      if (!linearUser.active) continue;
      const linearDisplayName = linearUser.displayName ?? linearUser.name ?? 'Unknown User';
      const linearEmail = linearUser.email ?? null;

      let platformUserId: string | null = null;
      let confidence = 0;

      if (linearEmail) {
        const emailMatch = platformUsers.find(
          (u) => u.email.toLowerCase() === linearEmail.toLowerCase(),
        );
        if (emailMatch) {
          platformUserId = emailMatch.id;
          confidence = 1.0;
        }
      }

      if (!platformUserId) {
        const nameMatch = this.fuzzyMatchByName(linearDisplayName, platformUsers);
        if (nameMatch) {
          platformUserId = nameMatch.userId;
          confidence = nameMatch.confidence;
        }
      }

      if (platformUserId && confidence >= 0.8) {
        const [existingIdentity] = await this.drizzle.db
          .select()
          .from(linearIdentities)
          .where(
            and(
              eq(linearIdentities.userId, platformUserId),
              eq(linearIdentities.workspaceId, workspace.id),
            ),
          )
          .limit(1);
        if (existingIdentity) {
          await this.drizzle.db
            .update(linearIdentities)
            .set({
              linearUserId: linearUser.id,
              linearEmail,
              linearDisplayName,
            })
            .where(eq(linearIdentities.id, existingIdentity.id));
        } else {
          await this.drizzle.db.insert(linearIdentities).values({
            linearUserId: linearUser.id,
            linearEmail,
            linearDisplayName,
            userId: platformUserId,
            workspaceId: workspace.id,
          });
        }
      }

      if (platformUserId) {
        results.push({
          platformUserId,
          linearUserId: linearUser.id,
          linearEmail,
          linearDisplayName,
          confidence,
        });
      }
    }

    this.logger.log(
      `Matched ${results.length}/${linearUsers.length} Linear users for org ${organizationId}`,
    );
    return results;
  }

  async findLinearUserByPlatformUser(
    organizationId: string,
    platformUserId: string,
  ): Promise<string | null> {
    const [result] = await this.drizzle.db
      .select({
        linearUserId: linearIdentities.linearUserId,
        workspaceOrgId: linearWorkspaces.organizationId,
      })
      .from(linearIdentities)
      .innerJoin(linearWorkspaces, eq(linearIdentities.workspaceId, linearWorkspaces.id))
      .where(eq(linearIdentities.userId, platformUserId))
      .limit(1);
    if (!result || result.workspaceOrgId !== organizationId) return null;
    return result.linearUserId;
  }

  async findPlatformUserByLinearUser(
    organizationId: string,
    linearUserId: string,
  ): Promise<string | null> {
    const [workspace] = await this.drizzle.db
      .select()
      .from(linearWorkspaces)
      .where(eq(linearWorkspaces.organizationId, organizationId))
      .limit(1);
    if (!workspace) return null;
    const [identity] = await this.drizzle.db
      .select()
      .from(linearIdentities)
      .where(
        and(
          eq(linearIdentities.linearUserId, linearUserId),
          eq(linearIdentities.workspaceId, workspace.id),
        ),
      )
      .limit(1);
    return identity?.userId ?? null;
  }

  async findCachedLinearIdentityByPlatformUser(
    organizationId: string,
    platformUserId: string,
  ): Promise<LinearTeamMember | null> {
    const [identity] = await this.drizzle.db
      .select({
        linearUserId: linearIdentities.linearUserId,
        linearDisplayName: linearIdentities.linearDisplayName,
        linearEmail: linearIdentities.linearEmail,
        platformUserId: users.id,
        platformUserName: users.name,
        platformUserEmail: users.email,
      })
      .from(linearIdentities)
      .innerJoin(linearWorkspaces, eq(linearIdentities.workspaceId, linearWorkspaces.id))
      .innerJoin(users, eq(linearIdentities.userId, users.id))
      .innerJoin(members, eq(users.id, members.userId))
      .where(
        and(
          eq(linearWorkspaces.organizationId, organizationId),
          eq(users.id, platformUserId),
          eq(members.organizationId, organizationId),
        ),
      )
      .limit(1);

    if (!identity) {
      return null;
    }

    return {
      linearUserId: identity.linearUserId,
      displayName:
        identity.linearDisplayName ?? identity.platformUserName ?? identity.platformUserEmail,
      email: identity.linearEmail ?? identity.platformUserEmail,
      platformUserId: identity.platformUserId,
    };
  }

  async listCachedOrgLinearUsers(organizationId: string): Promise<LinearTeamMember[]> {
    const identities = await this.drizzle.db
      .select({
        linearUserId: linearIdentities.linearUserId,
        linearDisplayName: linearIdentities.linearDisplayName,
        linearEmail: linearIdentities.linearEmail,
        platformUserId: users.id,
        platformUserName: users.name,
        platformUserEmail: users.email,
      })
      .from(linearIdentities)
      .innerJoin(linearWorkspaces, eq(linearIdentities.workspaceId, linearWorkspaces.id))
      .innerJoin(users, eq(linearIdentities.userId, users.id))
      .innerJoin(members, eq(users.id, members.userId))
      .where(
        and(
          eq(linearWorkspaces.organizationId, organizationId),
          eq(members.organizationId, organizationId),
        ),
      );

    return identities.map((identity) => ({
      linearUserId: identity.linearUserId,
      displayName:
        identity.linearDisplayName ?? identity.platformUserName ?? identity.platformUserEmail,
      email: identity.linearEmail ?? identity.platformUserEmail,
      platformUserId: identity.platformUserId,
    }));
  }

  private fuzzyMatchByName(
    name: string,
    platformUsers: Array<{ id: string; email: string; name: string | null }>,
  ): { userId: string; confidence: number } | null {
    if (!name) return null;
    const normalizedName = name
      .toLowerCase()
      .replace(/[^a-z\s]/g, '')
      .trim()
      .split(/\s+/)
      .sort()
      .join(' ');
    let bestMatch: { userId: string; confidence: number } | null = null;

    for (const user of platformUsers) {
      if (!user.name) continue;
      const normalizedUserName = user.name
        .toLowerCase()
        .replace(/[^a-z\s]/g, '')
        .trim()
        .split(/\s+/)
        .sort()
        .join(' ');
      const words1 = normalizedName.split(' ');
      const words2 = normalizedUserName.split(' ');
      let matches = 0;
      for (const w of words1) if (words2.includes(w)) matches++;
      const similarity = matches / Math.max(words1.length, words2.length);
      if (similarity > 0.7 && (!bestMatch || similarity > bestMatch.confidence)) {
        bestMatch = { userId: user.id, confidence: similarity };
      }
    }
    return bestMatch;
  }
}
