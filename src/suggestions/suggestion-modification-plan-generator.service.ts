import { Injectable } from '@nestjs/common';
import { VercelAiService, type LlmAnalyticsContext } from '../ai';
import type { taskSuggestions } from '../database/schema';
import {
  buildModificationSystemPrompt,
  buildModificationUserPrompt,
} from './suggestion-modification-prompts';
import {
  SuggestionModificationPlanSchema,
  type SuggestionModificationPlan,
} from './suggestion-modification-plan.schema';
import type { LinearTeamMember } from './suggestion.types';
import { DEFAULT_MODEL } from '../common/constants';

type SuggestionRow = typeof taskSuggestions.$inferSelect;

@Injectable()
export class SuggestionModificationPlanGeneratorService {
  constructor(private readonly aiService: VercelAiService) {}

  async generatePlan(
    suggestion: SuggestionRow,
    userId: string,
    prompt: string,
    roster: LinearTeamMember[],
  ): Promise<SuggestionModificationPlan> {
    const analytics: LlmAnalyticsContext = {
      distinctId: userId,
      traceId: `task_suggestion_modify_${suggestion.id}`,
      groups: { organization: suggestion.organizationId },
      privacyMode: true,
      properties: {
        aiSurface: 'task-suggestion-modify',
        suggestionId: suggestion.id,
      },
    };

    return this.aiService.generateStructuredOutput({
      model: DEFAULT_MODEL,
      instructions: buildModificationSystemPrompt(),
      messages: [
        {
          role: 'user',
          content: buildModificationUserPrompt(suggestion, prompt, roster),
        },
      ],
      temperature: 0.2,
      schema: SuggestionModificationPlanSchema,
      analytics,
    });
  }
}
