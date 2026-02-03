import { Injectable, Logger } from '@nestjs/common';
import { eq, and, gte, sql, desc } from 'drizzle-orm';
import { DrizzleService } from '../database/drizzle.service';
import {
  suggestionFeedback,
  type NormalizedTaskPriority,
} from '../database/schema';
import type { LearnedPreferences } from './suggestion.types';

const MIN_FEEDBACK_COUNT = 5; // Minimum samples needed for learning
const FEEDBACK_WINDOW_DAYS = 90; // Look back window for feedback analysis

@Injectable()
export class PreferenceLearnerService {
  private readonly logger = new Logger(PreferenceLearnerService.name);

  constructor(private readonly drizzle: DrizzleService) {}

  /**
   * Analyze user feedback patterns and return learned preferences
   */
  async getLearnedPreferences(
    userId: string,
    organizationId: string,
  ): Promise<LearnedPreferences> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - FEEDBACK_WINDOW_DAYS);

    const feedback = await this.drizzle.db
      .select()
      .from(suggestionFeedback)
      .where(
        and(
          eq(suggestionFeedback.userId, userId),
          eq(suggestionFeedback.organizationId, organizationId),
          eq(suggestionFeedback.action, 'approved'),
          gte(suggestionFeedback.createdAt, cutoffDate),
        ),
      )
      .orderBy(desc(suggestionFeedback.createdAt))
      .limit(100);

    if (feedback.length < MIN_FEEDBACK_COUNT) {
      this.logger.debug(
        `Insufficient feedback for user ${userId} (${feedback.length}/${MIN_FEEDBACK_COUNT})`,
      );
      return {};
    }

    return {
      priorityBias: this.analyzePriorityBias(feedback),
      titlePatterns: this.analyzeTitlePatterns(feedback),
      dueDatePatterns: this.analyzeDueDatePatterns(feedback),
      assigneePatterns: this.analyzeAssigneePatterns(feedback, userId),
    };
  }

  /**
   * Get organization-wide learned preferences
   */
  async getOrganizationPreferences(
    organizationId: string,
  ): Promise<LearnedPreferences> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - FEEDBACK_WINDOW_DAYS);

    const feedback = await this.drizzle.db
      .select()
      .from(suggestionFeedback)
      .where(
        and(
          eq(suggestionFeedback.organizationId, organizationId),
          eq(suggestionFeedback.action, 'approved'),
          gte(suggestionFeedback.createdAt, cutoffDate),
        ),
      )
      .orderBy(desc(suggestionFeedback.createdAt))
      .limit(500);

    if (feedback.length < MIN_FEEDBACK_COUNT * 2) {
      return {};
    }

    return {
      priorityBias: this.analyzePriorityBias(feedback),
      titlePatterns: this.analyzeTitlePatterns(feedback),
    };
  }

  /**
   * Get feedback statistics for a user
   */
  async getFeedbackStats(
    userId: string,
    organizationId: string,
  ): Promise<{
    totalApproved: number;
    totalRejected: number;
    modificationRate: number;
    mostModifiedField: string | null;
  }> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - FEEDBACK_WINDOW_DAYS);

    const feedback = await this.drizzle.db
      .select()
      .from(suggestionFeedback)
      .where(
        and(
          eq(suggestionFeedback.userId, userId),
          eq(suggestionFeedback.organizationId, organizationId),
          gte(suggestionFeedback.createdAt, cutoffDate),
        ),
      );

    const approved = feedback.filter((f) => f.action === 'approved');
    const rejected = feedback.filter((f) => f.action === 'rejected');
    const modified = approved.filter(
      (f) =>
        f.titleModified ||
        f.priorityModified ||
        f.dueDateModified ||
        f.assigneeModified,
    );

    // Count modifications by field
    const modCounts = {
      title: approved.filter((f) => f.titleModified).length,
      priority: approved.filter((f) => f.priorityModified).length,
      dueDate: approved.filter((f) => f.dueDateModified).length,
      assignee: approved.filter((f) => f.assigneeModified).length,
    };

    const mostModifiedField = Object.entries(modCounts).sort(
      ([, a], [, b]) => b - a,
    )[0];

    return {
      totalApproved: approved.length,
      totalRejected: rejected.length,
      modificationRate:
        approved.length > 0 ? modified.length / approved.length : 0,
      mostModifiedField: mostModifiedField[1] > 0 ? mostModifiedField[0] : null,
    };
  }

  private analyzePriorityBias(
    feedback: (typeof suggestionFeedback.$inferSelect)[],
  ): LearnedPreferences['priorityBias'] {
    const priorityModified = feedback.filter((f) => f.priorityModified);

    if (priorityModified.length < 3) {
      return undefined;
    }

    const priorityValues: Record<NormalizedTaskPriority, number> = {
      NONE: 0,
      LOW: 1,
      MEDIUM: 2,
      HIGH: 3,
      URGENT: 4,
    };

    let increases = 0;
    let decreases = 0;

    for (const f of priorityModified) {
      if (!f.originalPriority || !f.finalPriority) continue;

      const originalPriority = f.originalPriority as NormalizedTaskPriority;
      const finalPriority = f.finalPriority as NormalizedTaskPriority;
      const originalValue = priorityValues[originalPriority];
      const finalValue = priorityValues[finalPriority];

      if (finalValue > originalValue) increases++;
      if (finalValue < originalValue) decreases++;
    }

    const total = increases + decreases;
    if (total < 3) return undefined;

    const direction = increases > decreases ? 'increase' : 'decrease';
    const factor = Math.max(increases, decreases) / total;

    // Only return bias if it's significant (>60%)
    if (factor < 0.6) return undefined;

    return { direction, factor };
  }

  private analyzeTitlePatterns(
    feedback: (typeof suggestionFeedback.$inferSelect)[],
  ): LearnedPreferences['titlePatterns'] {
    const titleModified = feedback.filter(
      (f) => f.titleModified && f.finalTitle,
    );

    if (titleModified.length < 3) {
      return undefined;
    }

    // Check if user prefers titles starting with verbs
    const verbStarters = [
      'add',
      'fix',
      'update',
      'create',
      'implement',
      'remove',
      'refactor',
      'improve',
      'build',
      'design',
      'test',
      'review',
      'investigate',
      'resolve',
    ];

    let verbStartCount = 0;
    let totalLength = 0;

    for (const f of titleModified) {
      const title = f.finalTitle!.toLowerCase();
      if (verbStarters.some((v) => title.startsWith(v))) {
        verbStartCount++;
      }
      totalLength += f.finalTitle!.length;
    }

    const prefersVerbStart = verbStartCount / titleModified.length > 0.6;
    const averageLength = totalLength / titleModified.length;

    return { prefersVerbStart, averageLength };
  }

  private analyzeDueDatePatterns(
    feedback: (typeof suggestionFeedback.$inferSelect)[],
  ): LearnedPreferences['dueDatePatterns'] {
    const dueDateModified = feedback.filter(
      (f) => f.dueDateModified && f.finalDueDate,
    );

    if (dueDateModified.length < 3) {
      return undefined;
    }

    let sameDayCount = 0;
    let weekEndCount = 0;

    for (const f of dueDateModified) {
      const dueDate = f.finalDueDate!;
      const dayOfWeek = dueDate.getDay();

      // Check if due date is same day as created
      const createdDate = f.createdAt;
      if (
        dueDate.getFullYear() === createdDate.getFullYear() &&
        dueDate.getMonth() === createdDate.getMonth() &&
        dueDate.getDate() === createdDate.getDate()
      ) {
        sameDayCount++;
      }

      // Check if due date is Friday (5) or weekend
      if (dayOfWeek === 5 || dayOfWeek === 0) {
        weekEndCount++;
      }
    }

    return {
      prefersSameDayDeadlines: sameDayCount / dueDateModified.length > 0.4,
      prefersWeekEndDeadlines: weekEndCount / dueDateModified.length > 0.4,
    };
  }

  private analyzeAssigneePatterns(
    feedback: (typeof suggestionFeedback.$inferSelect)[],
    currentUserId: string,
  ): LearnedPreferences['assigneePatterns'] {
    const assigneeModified = feedback.filter(
      (f) => f.assigneeModified && f.finalAssigneeId,
    );

    if (assigneeModified.length < 3) {
      return undefined;
    }

    let selfAssignCount = 0;
    const assigneeCounts: Record<string, number> = {};

    for (const f of assigneeModified) {
      const assigneeId = f.finalAssigneeId!;

      if (assigneeId === currentUserId) {
        selfAssignCount++;
      }

      assigneeCounts[assigneeId] = (assigneeCounts[assigneeId] || 0) + 1;
    }

    // Get frequent assignees (assigned more than twice)
    const frequentAssignees = Object.entries(assigneeCounts)
      .filter(([, count]) => count > 2)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 5)
      .map(([id]) => id);

    return {
      prefersSelfAssignment: selfAssignCount / assigneeModified.length > 0.5,
      frequentAssignees,
    };
  }
}
