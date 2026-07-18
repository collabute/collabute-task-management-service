import { Injectable, Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import {
  DrizzleService,
  jiraSites,
  providerUserMappings,
  taskProviderConnections,
} from '../database';
import { users, members } from '../database/schema/references';
import { isUniqueViolation } from '../common/utils/pg-error.util';
import { JiraApiService } from './jira-api.service';
import type { JiraUserMatchResult } from './jira.types';

@Injectable()
export class JiraUserMatcherService {
  private readonly logger = new Logger(JiraUserMatcherService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly jiraApi: JiraApiService,
  ) {}

  async syncAndMatchUsers(
    organizationId: string,
    projectKey: string,
  ): Promise<JiraUserMatchResult[]> {
    const [site] = await this.drizzle.db
      .select()
      .from(jiraSites)
      .where(eq(jiraSites.organizationId, organizationId))
      .limit(1);
    if (!site) throw new Error('No Jira site connected');

    const [connection] = await this.drizzle.db
      .select()
      .from(taskProviderConnections)
      .where(
        and(
          eq(taskProviderConnections.organizationId, organizationId),
          eq(taskProviderConnections.providerType, 'JIRA'),
        ),
      )
      .limit(1);
    if (!connection) throw new Error('No Jira connection found');

    const jiraUsers = await this.jiraApi.listProjectMembers(organizationId, projectKey);
    const platformUsers = await this.drizzle.db
      .select({ id: users.id, email: users.email, name: users.name })
      .from(users)
      .innerJoin(members, eq(users.id, members.userId))
      .where(eq(members.organizationId, organizationId));

    const results: JiraUserMatchResult[] = [];

    for (const jiraUser of jiraUsers) {
      if (!jiraUser.active) continue;
      const jiraDisplayName = jiraUser.displayName ?? 'Unknown User';
      const jiraEmail = jiraUser.emailAddress ?? null;

      let platformUserId: string | null = null;
      let confidence = 0;

      // Match by email first
      if (jiraEmail) {
        const emailMatch = platformUsers.find(
          (u) => u.email.toLowerCase() === jiraEmail.toLowerCase(),
        );
        if (emailMatch) {
          platformUserId = emailMatch.id;
          confidence = 1.0;
        }
      }

      // Fallback: fuzzy match by name
      if (!platformUserId) {
        const nameMatch = this.fuzzyMatchByName(jiraDisplayName, platformUsers);
        if (nameMatch) {
          platformUserId = nameMatch.userId;
          confidence = nameMatch.confidence;
        }
      }

      // Store in generic provider_user_mappings table
      if (platformUserId && confidence >= 0.8) {
        const [existing] = await this.drizzle.db
          .select()
          .from(providerUserMappings)
          .where(
            and(
              eq(providerUserMappings.userId, platformUserId),
              eq(providerUserMappings.connectionId, connection.id),
            ),
          )
          .limit(1);

        try {
          if (existing) {
            await this.drizzle.db
              .update(providerUserMappings)
              .set({
                providerUserId: jiraUser.accountId,
                providerEmail: jiraEmail,
                providerDisplayName: jiraDisplayName,
                matchConfidence: String(confidence),
              })
              .where(eq(providerUserMappings.id, existing.id));
          } else {
            await this.drizzle.db.insert(providerUserMappings).values({
              providerUserId: jiraUser.accountId,
              providerEmail: jiraEmail,
              providerDisplayName: jiraDisplayName,
              matchConfidence: String(confidence),
              userId: platformUserId,
              connectionId: connection.id,
            });
          }
        } catch (error) {
          // unique (connection_id, provider_user_id): the provider identity is
          // already mapped to a different Collabute user. Matching is heuristic,
          // so first mapping wins — don't steal it, just skip this candidate.
          if (isUniqueViolation(error)) {
            this.logger.warn(
              `Jira user ${jiraUser.accountId} already mapped to another Collabute user on connection ${connection.id}; keeping the existing mapping`,
            );
            continue;
          }
          throw error;
        }
      }

      if (platformUserId) {
        results.push({
          platformUserId,
          jiraAccountId: jiraUser.accountId,
          jiraEmail,
          jiraDisplayName,
          confidence,
        });
      }
    }

    this.logger.log(
      `Matched ${results.length}/${jiraUsers.length} Jira users for org ${organizationId}`,
    );
    return results;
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
