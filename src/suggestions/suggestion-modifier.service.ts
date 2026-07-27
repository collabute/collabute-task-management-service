import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { ContextPublisherService } from '../context-graph/context-publisher.service';
import { DrizzleService } from '../database/drizzle.service';
import { suggestionAuditLog, taskSuggestions } from '../database/schema';
import { OpenRouterService } from '../ai';
import { runDbWithTransientRetry } from '../common/utils/db-transient-retry';
import { LinearUserMatcherService } from '../linear/linear-user-matcher.service';
import { LinearTeamRosterLoader } from './linear-team-roster.loader';
import { SuggestionModificationPlanApplier } from './suggestion-modification-plan-applier';
import { SuggestionModificationPlanGeneratorService } from './suggestion-modification-plan-generator.service';
import { getChangeFlags } from './suggestion-editable-field-diff';
import { SuggestionsService } from './suggestions.service';
import { TriageService } from './triage.service';
import type {
  ModifySuggestionInput,
  ModifySuggestionResult,
} from './suggestion.types';

@Injectable()
export class SuggestionModifierService {
  private readonly logger = new Logger(SuggestionModifierService.name);

  constructor(
    private readonly aiService: OpenRouterService,
    private readonly contextPublisher: ContextPublisherService,
    private readonly drizzle: DrizzleService,
    private readonly linearUserMatcher: LinearUserMatcherService,
    private readonly planApplier: SuggestionModificationPlanApplier,
    private readonly planGenerator: SuggestionModificationPlanGeneratorService,
    private readonly rosterLoader: LinearTeamRosterLoader,
    private readonly suggestionsService: SuggestionsService,
    private readonly triageService: TriageService,
  ) {}

  async modify(input: ModifySuggestionInput): Promise<ModifySuggestionResult> {
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new BadRequestException('Prompt is required');
    }

    if (!this.aiService.isAvailable()) {
      throw new ServiceUnavailableException(
        'AI suggestion editing is unavailable right now. Please try again later.',
      );
    }

    const suggestion = await runDbWithTransientRetry(
      'load suggestion for modify',
      () => this.getSuggestion(input.suggestionId, input.organizationId),
      { logger: this.logger },
    );
    if (!suggestion) {
      throw new NotFoundException(`Suggestion ${input.suggestionId} not found`);
    }

    if (suggestion.status !== 'PENDING') {
      throw new ConflictException(`Suggestion is not pending (status: ${suggestion.status})`);
    }

    const roster = await this.rosterLoader.loadDefaultTeamRoster(suggestion.organizationId);
    const plan = await this.planGenerator.generatePlan(
      suggestion,
      input.userId,
      prompt,
      roster,
    );

    const applyResult = await this.planApplier.applyPlan(suggestion, plan, {
      organizationId: suggestion.organizationId,
      userId: input.userId,
      roster,
    });

    if (applyResult.kind === 'clarification') {
      const current = await runDbWithTransientRetry(
        'load suggestion for modify clarification',
        () => this.suggestionsService.getById(input.suggestionId),
        { logger: this.logger },
      );
      if (!current) {
        throw new NotFoundException(`Suggestion ${input.suggestionId} not found`);
      }

      return {
        suggestion: current,
        clarification: applyResult.clarification,
      };
    }

    const resolvedEditableFields = applyResult.fields;
    const changeFlags = getChangeFlags(suggestion, resolvedEditableFields);

    if (Object.values(changeFlags).every((value) => !value)) {
      const current = await runDbWithTransientRetry(
        'load suggestion after no-op modify',
        () => this.suggestionsService.getById(input.suggestionId),
        { logger: this.logger },
      );
      if (!current) {
        throw new NotFoundException(`Suggestion ${input.suggestionId} not found`);
      }
      return { suggestion: current };
    }

    const revisionCount = (suggestion.revisionCount ?? 0) + 1;
    const now = new Date();

    await this.drizzle.db
      .update(taskSuggestions)
      .set({
        ...resolvedEditableFields,
        lastModifiedAt: now,
        lastModificationPrompt: prompt,
        revisionCount,
      })
      .where(eq(taskSuggestions.id, input.suggestionId));

    await this.drizzle.db.insert(suggestionAuditLog).values({
      suggestionId: input.suggestionId,
      action: 'modified',
      actorUserId: input.userId,
      actorType: 'user',
      previousStatus: suggestion.status,
      newStatus: suggestion.status,
      metadata: {
        prompt,
        revisionCount,
        changes: changeFlags,
      },
    });

    const assigneeUserId = resolvedEditableFields.suggestedAssigneeLinearId
      ? await this.linearUserMatcher.findPlatformUserByLinearUser(
          suggestion.organizationId,
          resolvedEditableFields.suggestedAssigneeLinearId,
        )
      : undefined;

    void this.contextPublisher.publishSuggestionReviewed({
      suggestionId: input.suggestionId,
      organizationId: suggestion.organizationId,
      userId: input.userId,
      action: 'modified',
      suggestionType: suggestion.type,
      originalConfidence: suggestion.confidence,
      modifications: changeFlags,
      sourceMeetingId: suggestion.sourceMeetingId ?? undefined,
      assigneeUserId: assigneeUserId ?? undefined,
    });

    await this.triageService.triageSuggestions([input.suggestionId], suggestion.organizationId);

    const updated = await runDbWithTransientRetry(
      'load suggestion after modify',
      () => this.suggestionsService.getById(input.suggestionId),
      { logger: this.logger },
    );
    if (!updated) {
      throw new NotFoundException(`Suggestion ${input.suggestionId} not found`);
    }

    return { suggestion: updated };
  }

  private async getSuggestion(id: string, organizationId: string) {
    const [row] = await this.drizzle.db
      .select()
      .from(taskSuggestions)
      .where(
        and(eq(taskSuggestions.id, id), eq(taskSuggestions.organizationId, organizationId)),
      )
      .limit(1);
    return row;
  }
}
