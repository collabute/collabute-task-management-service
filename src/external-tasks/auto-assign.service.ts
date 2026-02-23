import { Injectable, Logger } from '@nestjs/common';
import { generateText, Output, NoObjectGeneratedError } from 'ai';
import { z } from 'zod';
import {
  VercelAiService,
  type LlmAnalyticsContext,
} from '../ai/vercel-ai.service';
import { PosthogAnalyticsService } from '../ai/posthog-analytics.service';

const DEFAULT_MODEL = 'anthropic/claude-haiku-4.5';

const AssigneeSuggestionSchema = z.object({
  memberExternalId: z
    .string()
    .describe('The exact external ID of the team member from the list'),
  memberName: z.string().describe('Display name of the suggested team member'),
  confidence: z
    .number()
    .min(0)
    .max(1)
    .describe('Confidence score between 0.0 and 1.0'),
  reason: z.string().describe('Brief reason for the suggestion'),
  signals: z
    .array(z.string())
    .describe(
      'Relevant signals: task_history, topic_expertise, meeting_participation, current_workload, recent_decisions',
    ),
});

export type AssigneeSuggestion = z.infer<typeof AssigneeSuggestionSchema>;

export interface TeamMemberInput {
  externalId: string;
  displayName: string;
  email: string | null;
  avatarUrl?: string;
}

export interface GraphMemberContext {
  userId: string;
  name: string;
  assignedTaskCount: number;
  completedSimilarTasks: number;
  meetingParticipation: number;
  recentDecisionCount: number;
  topicExpertiseScore: number;
}

export interface TaskInput {
  id: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
}

@Injectable()
export class AutoAssignService {
  private readonly logger = new Logger(AutoAssignService.name);

  constructor(
    private readonly ai: VercelAiService,
    private readonly analytics: PosthogAnalyticsService,
  ) {}

  async suggestAssignees(
    task: TaskInput,
    teamMembers: TeamMemberInput[],
    graphContext: GraphMemberContext[],
    organizationId: string,
  ): Promise<AssigneeSuggestion[]> {
    if (!this.ai.getGateway()) {
      this.logger.warn('AI gateway not available — skipping auto-assign');
      return [];
    }

    if (teamMembers.length === 0) {
      return [];
    }

    const systemPrompt = this.buildSystemPrompt();
    const userPrompt = this.buildUserPrompt(task, teamMembers, graphContext);

    const trace = this.analytics.createTrace({
      name: 'auto-assign-suggestion',
      input: { taskId: task.id, organizationId },
      metadata: {
        teamMemberCount: teamMembers.length,
        hasGraphContext: graphContext.length > 0,
      },
    });

    try {
      const analytics: LlmAnalyticsContext = {
        traceId: `auto_assign_${task.id}`,
        groups: { organization: organizationId },
        privacyMode: true,
        properties: {
          aiSurface: 'task-auto-assign',
          taskId: task.id,
        },
      };

      const { output } = await generateText({
        model: this.ai.getLanguageModel(DEFAULT_MODEL, analytics),
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        output: Output.array({ element: AssigneeSuggestionSchema }),
        temperature: 0.3,
      });

      if (!output) {
        this.logger.warn('Auto-assign returned no output — falling back');
        return this.workloadFallback(teamMembers, graphContext);
      }

      const validIds = new Set(teamMembers.map((m) => m.externalId));
      const filtered = (output as AssigneeSuggestion[])
        .filter((s) => validIds.has(s.memberExternalId))
        .slice(0, 3);

      this.logger.log(
        `Auto-assign: ${filtered.length} suggestions for task=${task.id}`,
      );

      if (trace) {
        trace.update({ output: filtered });
      }
      await this.analytics.flush();

      return filtered;
    } catch (error) {
      if (NoObjectGeneratedError.isInstance(error)) {
        this.logger.warn(
          `Auto-assign schema mismatch — raw text: ${error.text?.slice(0, 200)}`,
        );
      } else {
        const message =
          error instanceof Error ? error.message : 'Unknown error';
        this.logger.error(`Auto-assign AI call failed: ${message}`);
      }

      if (trace) {
        trace.update({
          output: {
            error: error instanceof Error ? error.message : 'Unknown error',
            fallback: 'workload',
          },
        });
      }
      await this.analytics.flush();

      return this.workloadFallback(teamMembers, graphContext);
    }
  }

  private buildSystemPrompt(): string {
    return `You are a task assignment assistant. Given a task and team members with context signals, recommend 2-3 best assignees.

Consider these signals (in order of importance):
1. Task history — members who completed similar tasks
2. Topic expertise — members active in related topics/meetings
3. Workload — prefer members with fewer active tasks
4. Meeting participation — recent activity signals engagement
5. Recent decisions — decision-makers may suit strategic tasks

Rules:
- Only suggest members from the provided list
- Use the exact memberExternalId from the list
- Return 2-3 suggestions ranked by confidence (highest first)
- Confidence: 0.0–1.0
- Keep reasons concise (one sentence)
- If context is limited, still suggest but with lower confidence

Return a JSON array of assignee suggestions.`;
  }

  private buildUserPrompt(
    task: TaskInput,
    teamMembers: TeamMemberInput[],
    graphContext: GraphMemberContext[],
  ): string {
    const memberLines = teamMembers.map((m) => {
      const ctx = graphContext.find(
        (g) =>
          g.name.toLowerCase() === m.displayName.toLowerCase() ||
          g.name
            .toLowerCase()
            .includes(m.displayName.split(' ')[0].toLowerCase()),
      );

      const stats = ctx
        ? `workload=${ctx.assignedTaskCount}, completed_similar=${ctx.completedSimilarTasks}, meetings_30d=${ctx.meetingParticipation}, decisions_30d=${ctx.recentDecisionCount}`
        : 'no context available';

      return `- ${m.displayName} (id: ${m.externalId}, email: ${m.email ?? 'N/A'}) [${stats}]`;
    });

    return `## Task
Title: ${task.title}
Description: ${task.description ?? 'No description'}
Status: ${task.status}
Priority: ${task.priority}

## Team Members
${memberLines.join('\n')}

Suggest 2-3 best assignees for this task.`;
  }

  /**
   * Workload-based fallback when AI fails.
   * Ranks members by fewest active tasks, breaking ties by expertise.
   */
  private workloadFallback(
    teamMembers: TeamMemberInput[],
    graphContext: GraphMemberContext[],
  ): AssigneeSuggestion[] {
    if (graphContext.length === 0) {
      // No context — return first 2 members with low confidence
      return teamMembers.slice(0, 2).map((m) => ({
        memberExternalId: m.externalId,
        memberName: m.displayName,
        confidence: 0.3,
        reason: 'Suggested based on team membership (no AI context)',
        signals: [],
      }));
    }

    const ranked = teamMembers
      .map((m) => {
        const ctx = graphContext.find(
          (g) =>
            g.name.toLowerCase() === m.displayName.toLowerCase() ||
            g.name
              .toLowerCase()
              .includes(m.displayName.split(' ')[0].toLowerCase()),
        );
        return { member: m, ctx };
      })
      .filter(({ ctx }) => !!ctx)
      .sort((a, b) => {
        const aCtx = a.ctx!;
        const bCtx = b.ctx!;
        // Lower workload is better, higher expertise is better
        const aScore =
          aCtx.completedSimilarTasks * 2 +
          aCtx.topicExpertiseScore -
          aCtx.assignedTaskCount;
        const bScore =
          bCtx.completedSimilarTasks * 2 +
          bCtx.topicExpertiseScore -
          bCtx.assignedTaskCount;
        return bScore - aScore;
      });

    return ranked.slice(0, 2).map(({ member, ctx }) => ({
      memberExternalId: member.externalId,
      memberName: member.displayName,
      confidence: 0.4,
      reason: `Workload-based: ${ctx!.assignedTaskCount} active, ${ctx!.completedSimilarTasks} similar completed`,
      signals: ['current_workload', 'task_history'],
    }));
  }
}
