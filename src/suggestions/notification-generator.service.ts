import { Injectable, Logger } from '@nestjs/common';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import {
  VercelAiService,
  PosthogAnalyticsService,
  type LlmAnalyticsContext,
} from '../ai';
import type { SuggestionWithDetails } from './suggestion.types';

const DEFAULT_MODEL = 'anthropic/claude-haiku-4.5';

// Zod schema for structured output
const NotificationContentSchema = z.object({
  title: z.string(),
  description: z.string(),
});

export interface NotificationContent {
  title: string;
  description: string;
}

export interface GenerateNotificationInput {
  suggestions: SuggestionWithDetails[];
  meetingTitle: string;
  meetingBrief?: string;
}

export interface GenerateMeetingCompletedInput {
  meetingTitle: string;
  suggestionCount: number;
  actionItemCount?: number;
}

export interface GenerateTaskUpdateInput {
  taskTitle: string;
  taskKey: string;
  action: 'created' | 'updated' | 'approved' | 'completed';
  providerName: string;
}

/**
 * Generates AI-powered notification content for the desktop inbox.
 * All notification titles and descriptions are generated dynamically
 * based on context - no static templates.
 */
@Injectable()
export class NotificationGeneratorService {
  private readonly logger = new Logger(NotificationGeneratorService.name);

  constructor(
    private readonly aiService: VercelAiService,
    private readonly analytics: PosthogAnalyticsService,
  ) {}

  /**
   * Generate notification content for new suggestions from a meeting
   */
  async generateSuggestionNotification(
    input: GenerateNotificationInput,
  ): Promise<NotificationContent> {
    if (!this.aiService.isAvailable() || input.suggestions.length === 0) {
      return this.fallbackSuggestionNotification(input);
    }

    try {
      const content = await this.callAI(
        this.buildSuggestionPrompt(input),
        'suggestion_notification',
      );
      return content;
    } catch (error) {
      this.logger.warn(
        'Failed to generate AI notification, using fallback',
        error,
      );
      return this.fallbackSuggestionNotification(input);
    }
  }

  /**
   * Generate notification content for meeting completion
   */
  async generateMeetingCompletedNotification(
    input: GenerateMeetingCompletedInput,
  ): Promise<NotificationContent> {
    if (!this.aiService.isAvailable()) {
      return this.fallbackMeetingCompletedNotification(input);
    }

    try {
      const content = await this.callAI(
        this.buildMeetingCompletedPrompt(input),
        'meeting_completed_notification',
      );
      return content;
    } catch (error) {
      this.logger.warn(
        'Failed to generate AI notification, using fallback',
        error,
      );
      return this.fallbackMeetingCompletedNotification(input);
    }
  }

  /**
   * Generate notification content for task updates
   */
  async generateTaskUpdateNotification(
    input: GenerateTaskUpdateInput,
  ): Promise<NotificationContent> {
    if (!this.aiService.isAvailable()) {
      return this.fallbackTaskUpdateNotification(input);
    }

    try {
      const content = await this.callAI(
        this.buildTaskUpdatePrompt(input),
        'task_update_notification',
      );
      return content;
    } catch (error) {
      this.logger.warn(
        'Failed to generate AI notification, using fallback',
        error,
      );
      return this.fallbackTaskUpdateNotification(input);
    }
  }

  private async callAI(
    prompt: string,
    context: string,
  ): Promise<NotificationContent> {
    const trace = this.analytics.createTrace({
      name: 'notification-generation',
      input: { context, promptLength: prompt.length },
    });

    const generation = trace?.generation({
      name: context,
      model: DEFAULT_MODEL,
      input: { prompt },
    });

    const systemPrompt = `You are a notification writer for a meeting productivity app.
Your job is to write concise, friendly notification content.

Rules:
- Title: Max 50 chars, be specific and action-oriented
- Description: Max 100 chars, summarize key details
- Be conversational but professional
- Use the meeting/task context to be specific
- Never use generic phrases like "Click to view"

Output JSON: { "title": "...", "description": "..." }`;

    try {
      if (!this.aiService.getGateway()) {
        throw new Error('AI gateway not available');
      }

      const analytics: LlmAnalyticsContext = {
        traceId: `task_notification_${context}_${Date.now()}`,
        privacyMode: true,
        properties: {
          aiSurface: 'task-notification-generation',
          context,
        },
      };

      const { output } = await generateText({
        model: this.aiService.getLanguageModel(DEFAULT_MODEL, analytics),
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: prompt },
        ],
        output: Output.object({ schema: NotificationContentSchema }),
        temperature: 0.4,
      });

      if (!output) {
        throw new Error('AI did not return structured output');
      }

      const response = output as unknown as NotificationContent;

      generation?.end({ output: response });
      trace?.update({ output: response });
      this.analytics.flush().catch(() => {});

      this.logger.debug(`Generated ${context} notification: ${response.title}`);
      return response;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      generation?.end({ output: null, statusMessage: message });
      trace?.update({ output: { error: message } });
      this.analytics.flush().catch(() => {});
      throw error;
    }
  }

  private buildSuggestionPrompt(input: GenerateNotificationInput): string {
    const count = input.suggestions.length;
    const types = input.suggestions.map((s) => s.type);
    const createCount = types.filter((t) => t === 'CREATE_TASK').length;
    const updateCount = types.filter((t) => t !== 'CREATE_TASK').length;

    const taskTitles = input.suggestions
      .slice(0, 3)
      .map((s) => s.suggestedTitle || s.title)
      .join(', ');

    return `Generate a notification for ${count} new task suggestion${count > 1 ? 's' : ''} from a meeting.

Meeting: "${input.meetingTitle}"
${input.meetingBrief ? `Brief: ${input.meetingBrief.slice(0, 200)}` : ''}
Suggestions: ${createCount} new task${createCount !== 1 ? 's' : ''}, ${updateCount} update${updateCount !== 1 ? 's' : ''}
Sample tasks: ${taskTitles}

Write a notification that tells the user about these suggestions specifically.`;
  }

  private buildMeetingCompletedPrompt(
    input: GenerateMeetingCompletedInput,
  ): string {
    return `Generate a notification for a completed meeting processing.

Meeting: "${input.meetingTitle}"
Suggestions found: ${input.suggestionCount}
${input.actionItemCount ? `Action items: ${input.actionItemCount}` : ''}

Write a notification that summarizes what's ready for the user to review.`;
  }

  private buildTaskUpdatePrompt(input: GenerateTaskUpdateInput): string {
    const actionVerbs: Record<string, string> = {
      created: 'was created',
      updated: 'was updated',
      approved: 'was approved and synced',
      completed: 'was marked complete',
    };

    return `Generate a notification for a task action.

Task: "${input.taskTitle}" (${input.taskKey})
Action: Task ${actionVerbs[input.action]}
Provider: ${input.providerName}

Write a brief notification about this task action.`;
  }

  // Fallback methods when AI is unavailable
  private fallbackSuggestionNotification(
    input: GenerateNotificationInput,
  ): NotificationContent {
    const count = input.suggestions.length;
    const firstTask =
      input.suggestions[0]?.suggestedTitle || input.suggestions[0]?.title;

    return {
      title: `${count} task${count > 1 ? 's' : ''} from ${this.truncate(input.meetingTitle, 25)}`,
      description:
        count === 1
          ? firstTask || 'New task suggestion available'
          : `Including: ${firstTask}${count > 1 ? ` +${count - 1} more` : ''}`,
    };
  }

  private fallbackMeetingCompletedNotification(
    input: GenerateMeetingCompletedInput,
  ): NotificationContent {
    return {
      title: `${this.truncate(input.meetingTitle, 35)} processed`,
      description:
        input.suggestionCount > 0
          ? `${input.suggestionCount} task suggestion${input.suggestionCount > 1 ? 's' : ''} ready for review`
          : 'Meeting transcript is ready',
    };
  }

  private fallbackTaskUpdateNotification(
    input: GenerateTaskUpdateInput,
  ): NotificationContent {
    const actionTitles: Record<string, string> = {
      created: 'Task created',
      updated: 'Task updated',
      approved: 'Task synced',
      completed: 'Task completed',
    };

    return {
      title: `${actionTitles[input.action]}: ${input.taskKey}`,
      description: this.truncate(input.taskTitle, 80),
    };
  }

  private truncate(str: string, maxLen: number): string {
    if (str.length <= maxLen) return str;
    return str.slice(0, maxLen - 3) + '...';
  }
}
