import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { VercelAiService, type LlmAnalyticsContext } from '../ai';
import { ContextPublisherService } from '../context-graph/context-publisher.service';
import { DrizzleService } from '../database/drizzle.service';
import {
  suggestionAuditLog,
  taskSuggestions,
  type NormalizedTaskPriority,
} from '../database/schema';
import { LinearApiService } from '../linear/linear-api.service';
import { LinearUserMatcherService } from '../linear/linear-user-matcher.service';
import type { LinearUser } from '../linear/linear.types';
import { runDbWithTransientRetry } from '../common/utils/db-transient-retry';
import { AssigneeResolverService } from './assignee-resolver.service';
import { resolveDate } from './date-resolver';
import { SuggestionsService } from './suggestions.service';
import { TriageService } from './triage.service';
import type { ModifySuggestionInput, SuggestionWithDetails } from './suggestion.types';

const DEFAULT_MODEL = 'openai/gpt-5.4-mini';
const LINEAR_RECONNECT_REQUIRED_CODE = 'LINEAR_RECONNECT_REQUIRED';
const PRIORITY_VALUES: [NormalizedTaskPriority, ...NormalizedTaskPriority[]] = [
  'NONE',
  'LOW',
  'MEDIUM',
  'HIGH',
  'URGENT',
];

const TitleOperationSchema = z.union([
  z.object({ op: z.literal('keep') }),
  z.object({ op: z.literal('set'), value: z.string().trim().min(1) }),
]);

const DescriptionOperationSchema = z.union([
  z.object({ op: z.literal('keep') }),
  z.object({ op: z.literal('clear') }),
  z.object({ op: z.literal('set'), value: z.string().trim().min(1) }),
]);

const PriorityOperationSchema = z.union([
  z.object({ op: z.literal('keep') }),
  z.object({ op: z.literal('set'), value: z.enum(PRIORITY_VALUES) }),
]);

const DueDateOperationSchema = z.union([
  z.object({ op: z.literal('keep') }),
  z.object({ op: z.literal('clear') }),
  z.object({
    op: z.literal('set'),
    // Both fields are required for strict structured-output JSON schema; use "" when unused.
    value: z.string(),
    expression: z.string(),
  }),
]);

const AssigneeOperationSchema = z.union([
  z.object({ op: z.literal('keep') }),
  z.object({ op: z.literal('clear') }),
  z.object({ op: z.literal('self') }),
  z.object({ op: z.literal('set'), value: z.string().trim().min(1) }),
]);

const SuggestionModificationPlanSchema = z.object({
  title: TitleOperationSchema,
  description: DescriptionOperationSchema,
  priority: PriorityOperationSchema,
  dueDate: DueDateOperationSchema,
  assignee: AssigneeOperationSchema,
});

type SuggestionModificationPlan = z.infer<typeof SuggestionModificationPlanSchema>;
type EditableSuggestionRecord = Pick<
  typeof taskSuggestions.$inferSelect,
  | 'suggestedAssigneeId'
  | 'suggestedTitle'
  | 'suggestedDescription'
  | 'suggestedPriority'
  | 'suggestedDueDate'
  | 'suggestedAssigneeLinearId'
  | 'suggestedAssigneeName'
  | 'rawDueDateExpression'
>;
type ResolvedDueDate = {
  date: Date;
  expression: string | null;
};
type ResolvedAssignee = {
  linearUserId: string;
  displayName: string;
  platformUserId: string | null;
};

@Injectable()
export class SuggestionModifierService {
  private readonly logger = new Logger(SuggestionModifierService.name);

  constructor(
    private readonly aiService: VercelAiService,
    private readonly assigneeResolver: AssigneeResolverService,
    private readonly contextPublisher: ContextPublisherService,
    private readonly drizzle: DrizzleService,
    private readonly linearApi: LinearApiService,
    private readonly linearUserMatcher: LinearUserMatcherService,
    private readonly suggestionsService: SuggestionsService,
    private readonly triageService: TriageService,
  ) {}

  async modify(input: ModifySuggestionInput): Promise<SuggestionWithDetails> {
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

    const plan = await this.generateModificationPlan(suggestion, input.userId, prompt);
    const resolvedEditableFields = await this.resolveEditableFields(suggestion, input, plan);
    const changeFlags = this.getChangeFlags(suggestion, resolvedEditableFields);

    if (Object.values(changeFlags).every((value) => !value)) {
      const current = await runDbWithTransientRetry(
        'load suggestion after no-op modify',
        () => this.suggestionsService.getById(input.suggestionId),
        { logger: this.logger },
      );
      if (!current) {
        throw new NotFoundException(`Suggestion ${input.suggestionId} not found`);
      }
      return current;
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

    return updated;
  }

  private async generateModificationPlan(
    suggestion: typeof taskSuggestions.$inferSelect,
    userId: string,
    prompt: string,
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
      system: this.buildSystemPrompt(),
      messages: [{ role: 'user', content: this.buildUserPrompt(suggestion, prompt) }],
      temperature: 0.2,
      schema: SuggestionModificationPlanSchema,
      analytics,
    });
  }

  private buildSystemPrompt(): string {
    return `You edit an existing pending task suggestion.

Only modify these editable fields:
- title
- description
- priority
- dueDate
- assignee

Rules:
- Never change status, type, source context, duplicate metadata, provider metadata, or target task references.
- Use "keep" for any field the user did not ask to change.
- Use "clear" only when the user explicitly asks to remove a value.
- dueDate must stay "keep" unless the user explicitly asks to change or remove the due date or deadline.
- assignee must stay "keep" unless the user explicitly asks to change who owns the task.
- Use assignee.op="self" only when the user clearly means the current authenticated user.
- For due dates with op="set", always include both value and expression strings. Use value as an ISO timestamp when a concrete date is clear and set expression to "". Use expression for relative phrases like "next Friday" or "tomorrow" and set value to "".
- Do not invent details the user did not request.

Return only the structured object.`;
  }

  private buildUserPrompt(
    suggestion: typeof taskSuggestions.$inferSelect,
    prompt: string,
  ): string {
    return `User instruction:
${prompt}

Current suggestion fields:
- title: ${suggestion.suggestedTitle ?? 'none'}
- description: ${suggestion.suggestedDescription ?? 'none'}
- priority: ${suggestion.suggestedPriority ?? 'none'}
- dueDateCanonical: ${suggestion.suggestedDueDate?.toISOString() ?? 'none'}
- dueDateExpressionContext: ${suggestion.rawDueDateExpression ?? 'none'}
- assignee: ${suggestion.suggestedAssigneeName ?? 'none'}

Only return operations for the editable fields.`;
  }

  private async resolveEditableFields(
    suggestion: typeof taskSuggestions.$inferSelect,
    input: ModifySuggestionInput,
    plan: SuggestionModificationPlan,
  ): Promise<EditableSuggestionRecord> {
    const promptTargetsDueDate = this.promptTargetsDueDate(input.prompt);
    const promptTargetsAssignee = this.promptTargetsAssignee(input.prompt);
    const nextFields: EditableSuggestionRecord = {
      suggestedTitle: suggestion.suggestedTitle,
      suggestedDescription: suggestion.suggestedDescription,
      suggestedPriority: suggestion.suggestedPriority,
      suggestedDueDate: suggestion.suggestedDueDate,
      suggestedAssigneeId: suggestion.suggestedAssigneeId,
      suggestedAssigneeLinearId: suggestion.suggestedAssigneeLinearId,
      suggestedAssigneeName: suggestion.suggestedAssigneeName,
      rawDueDateExpression: suggestion.rawDueDateExpression,
    };

    if (plan.title.op === 'set') {
      nextFields.suggestedTitle = plan.title.value.trim();
    }

    if (plan.description.op === 'set') {
      nextFields.suggestedDescription = plan.description.value.trim();
    } else if (plan.description.op === 'clear') {
      nextFields.suggestedDescription = null;
    }

    if (plan.priority.op === 'set') {
      nextFields.suggestedPriority = plan.priority.value;
    }

    const dueDateOperation = promptTargetsDueDate ? plan.dueDate : { op: 'keep' as const };
    if (dueDateOperation.op === 'clear') {
      nextFields.suggestedDueDate = null;
      nextFields.rawDueDateExpression = null;
    } else if (dueDateOperation.op === 'set') {
      const resolvedDueDate = this.resolveDueDate(dueDateOperation);
      if (!this.shouldPreserveExistingDueDate(suggestion, resolvedDueDate)) {
        nextFields.suggestedDueDate = resolvedDueDate.date;
        nextFields.rawDueDateExpression = resolvedDueDate.expression;
      }
    }

    const assigneeOperation = !promptTargetsAssignee
      ? ({ op: 'keep' } as const)
      : this.promptImpliesSelfAssignment(input.prompt)
        ? ({ op: 'self' } as const)
        : plan.assignee;

    if (assigneeOperation.op === 'clear') {
      nextFields.suggestedAssigneeId = null;
      nextFields.suggestedAssigneeLinearId = null;
      nextFields.suggestedAssigneeName = null;
    } else if (assigneeOperation.op === 'self') {
      const resolved = await this.resolveSelfAssignee(suggestion.organizationId, input.userId);
      nextFields.suggestedAssigneeId = resolved.platformUserId;
      nextFields.suggestedAssigneeLinearId = resolved.linearUserId;
      nextFields.suggestedAssigneeName = resolved.displayName;
    } else if (assigneeOperation.op === 'set') {
      const resolved = await this.resolveNamedAssignee(
        suggestion.organizationId,
        assigneeOperation.value,
      );
      nextFields.suggestedAssigneeId = resolved.platformUserId;
      nextFields.suggestedAssigneeLinearId = resolved.linearUserId;
      nextFields.suggestedAssigneeName = resolved.displayName;
    }

    return nextFields;
  }

  private resolveDueDate(
    operation: Extract<SuggestionModificationPlan['dueDate'], { op: 'set' }>,
  ): ResolvedDueDate {
    const value = operation.value?.trim();
    if (value) {
      const parsed = new Date(value);
      if (!Number.isNaN(parsed.getTime())) {
        return {
          date: parsed,
          expression: this.isIsoDateString(value) ? (operation.expression?.trim() ?? null) : value,
        };
      }
    }

    const expression = operation.expression?.trim() || value;
    if (!expression) {
      throw new BadRequestException('Unable to resolve due date from the prompt');
    }

    const resolved = resolveDate(expression);
    if (!resolved) {
      throw new BadRequestException(`Unable to resolve due date "${expression}"`);
    }

    return {
      date: resolved.date,
      expression: resolved.expression,
    };
  }

  private shouldPreserveExistingDueDate(
    suggestion: typeof taskSuggestions.$inferSelect,
    next: ResolvedDueDate,
  ): boolean {
    return (
      !this.dateChanged(suggestion.suggestedDueDate, next.date) &&
      this.normalizeTextValue(suggestion.rawDueDateExpression) ===
        this.normalizeTextValue(next.expression)
    );
  }

  private async resolveSelfAssignee(
    organizationId: string,
    userId: string,
  ): Promise<{ linearUserId: string; displayName: string; platformUserId: string }> {
    const cachedIdentity = await this.linearUserMatcher.findCachedLinearIdentityByPlatformUser(
      organizationId,
      userId,
    );
    try {
      const teamMembers = await this.getDefaultTeamMembers(organizationId);
      if (!cachedIdentity) {
        throw new BadRequestException(
          'Your account is not matched to a Linear user yet. Sync Linear users in Settings first.',
        );
      }

      const member = teamMembers.find((item) => item.id === cachedIdentity.linearUserId && item.active);
      if (!member) {
        throw new BadRequestException(
          'Your Linear user is not available in the default team for assignee suggestions.',
        );
      }

      return {
        linearUserId: member.id,
        displayName: member.displayName ?? member.name,
        platformUserId: userId,
      };
    } catch (error) {
      if (!this.isLinearReconnectRequiredError(error) || !cachedIdentity) {
        throw error;
      }

      return {
        linearUserId: cachedIdentity.linearUserId,
        displayName: cachedIdentity.displayName,
        platformUserId: userId,
      };
    }
  }

  private async resolveNamedAssignee(
    organizationId: string,
    assigneeName: string,
  ): Promise<ResolvedAssignee> {
    try {
      const teamMembers = await this.getDefaultTeamMembers(organizationId);
      const liveMembers = teamMembers
        .filter((member) => member.active)
        .map((member) => ({
          linearUserId: member.id,
          displayName: member.displayName ?? member.name,
          email: member.email,
        }));

      return this.resolveAssigneeAgainstMembers(organizationId, assigneeName, liveMembers);
    } catch (error) {
      if (!this.isLinearReconnectRequiredError(error)) {
        throw error;
      }

      const cachedMembers = await this.linearUserMatcher.listCachedOrgLinearUsers(organizationId);
      const fallback = this.assigneeResolver.resolveAssignee(assigneeName, {
        linearTeamMembers: cachedMembers,
      });

      if (!fallback) {
        throw error;
      }

      return {
        linearUserId: fallback.linearUserId,
        displayName: fallback.displayName,
        platformUserId: fallback.platformUserId ?? null,
      };
    }
  }

  private async getDefaultTeamMembers(organizationId: string): Promise<LinearUser[]> {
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

    return this.linearApi.listTeamMembers(organizationId, status.defaultTeamId);
  }

  private promptImpliesSelfAssignment(prompt: string): boolean {
    const normalized = prompt.toLowerCase().replace(/[-–—]+/g, ' ');

    if (
      /\b(?:do\s+not|don't|dont|not)\s+assign(?:ed)?(?:\s+\w+){0,3}\s+to\s+me\b/.test(
        normalized,
      ) ||
      /\bnot\s+me\b/.test(normalized) ||
      /\binstead\s+of\s+me\b/.test(normalized)
    ) {
      return false;
    }

    return (
      /\bassign(?:ed)?(?:\s+\w+){0,3}\s+to\s+me\b/.test(normalized) ||
      /\bassign(?:ed)?(?:\s+\w+){0,3}\s+to\s+myself\b/.test(normalized) ||
      /\bmake\s+me\s+the\s+assignee\b/.test(normalized) ||
      /\bgive\s+it\s+to\s+me\b/.test(normalized) ||
      /\bi(?:\s+will|'ll)\s+take\s+it\b/.test(normalized)
    );
  }

  private promptTargetsDueDate(prompt: string): boolean {
    const normalized = prompt.toLowerCase().trim().replace(/[-–—]+/g, ' ');
    const referencesDueField =
      /\b(due date|deadline|target date|delivery date)\b/.test(normalized) ||
      /\b(due|deadline)\b/.test(normalized);
    const requestsDateChange =
      /\b(move|push|postpone|delay|set|change|update|reschedule|remove|clear)\b/.test(normalized);
    const containsDateExpression =
      /\b(today|tomorrow|next week|end of week|end of month|eod|eow|eom|asap|urgent|immediately)\b/.test(
        normalized,
      ) ||
      /\b(?:by|this|next)\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(
        normalized,
      ) ||
      /\bin \d+ (?:days?|weeks?)\b/.test(normalized) ||
      /\b(?:early|mid|late)\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)(?:\s+\d{4})?\b/.test(
        normalized,
      ) ||
      /\b(?:beginning|middle|end) of (?:january|february|march|april|may|june|july|august|september|october|november|december)(?:\s+\d{4})?\b/.test(
        normalized,
      ) ||
      /\b\d{4}-\d{2}-\d{2}\b/.test(normalized);

    return referencesDueField || (requestsDateChange && containsDateExpression);
  }

  private promptTargetsAssignee(prompt: string): boolean {
    const normalized = prompt.toLowerCase().trim().replace(/[-–—]+/g, ' ');
    return (
      this.promptImpliesSelfAssignment(prompt) ||
      /\b(assign(?:ed|ment)?|assignee|owner|ownership|responsible)\b/.test(normalized) ||
      (/\b(set|change|update|make|give|move|switch|reassign)\b/.test(normalized) &&
        /\bto\s+(?:me|myself|[a-z][a-z]+(?:\s+[a-z][a-z]+){0,2})\b/.test(normalized))
    );
  }

  private async resolveAssigneeAgainstMembers(
    organizationId: string,
    assigneeName: string,
    linearTeamMembers: Array<{
      linearUserId: string;
      displayName: string;
      email?: string;
      platformUserId?: string;
    }>,
  ): Promise<ResolvedAssignee> {
    const resolved = this.assigneeResolver.resolveAssignee(assigneeName, {
      linearTeamMembers,
    });

    if (!resolved) {
      throw new BadRequestException(`Unable to resolve assignee "${assigneeName}"`);
    }

    return {
      linearUserId: resolved.linearUserId,
      displayName: resolved.displayName,
      platformUserId:
        resolved.platformUserId ??
        (await this.linearUserMatcher.findPlatformUserByLinearUser(
          organizationId,
          resolved.linearUserId,
        )),
    };
  }

  private isLinearReconnectRequiredError(error: unknown): boolean {
    if (!(error instanceof BadRequestException)) {
      return false;
    }

    const response = error.getResponse();
    if (typeof response === 'string') {
      return response.includes(LINEAR_RECONNECT_REQUIRED_CODE);
    }

    if (!response || typeof response !== 'object') {
      return false;
    }

    const code =
      ('code' in response && typeof response.code === 'string'
        ? response.code
        : undefined) ??
      ('message' in response &&
      response.message &&
      typeof response.message === 'object' &&
      'code' in response.message &&
      typeof response.message.code === 'string'
        ? response.message.code
        : undefined);

    return code === LINEAR_RECONNECT_REQUIRED_CODE;
  }

  private normalizeTextValue(value: string | null | undefined): string | null {
    if (typeof value !== 'string') {
      return null;
    }

    const normalized = value.trim().toLowerCase().replace(/[-–—]+/g, ' ');
    return normalized.length > 0 ? normalized : null;
  }

  private getChangeFlags(
    current: typeof taskSuggestions.$inferSelect,
    next: EditableSuggestionRecord,
  ) {
    return {
      titleModified: (current.suggestedTitle ?? null) !== (next.suggestedTitle ?? null),
      descriptionModified:
        (current.suggestedDescription ?? null) !== (next.suggestedDescription ?? null),
      priorityModified: (current.suggestedPriority ?? null) !== (next.suggestedPriority ?? null),
      dueDateModified:
        this.dateChanged(current.suggestedDueDate, next.suggestedDueDate) ||
        (current.rawDueDateExpression ?? null) !== (next.rawDueDateExpression ?? null),
      assigneeModified:
        (current.suggestedAssigneeLinearId ?? null) !==
        (next.suggestedAssigneeLinearId ?? null),
    };
  }

  private dateChanged(left: Date | null, right: Date | null): boolean {
    if (left === null && right === null) {
      return false;
    }

    if (left === null || right === null) {
      return true;
    }

    return left.getTime() !== right.getTime();
  }

  private isIsoDateString(value: string): boolean {
    return /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value);
  }

  private async getSuggestion(id: string, organizationId: string) {
    const [suggestion] = await this.drizzle.db
      .select()
      .from(taskSuggestions)
      .where(
        and(
          eq(taskSuggestions.id, id),
          eq(taskSuggestions.organizationId, organizationId),
        ),
      )
      .limit(1);
    return suggestion;
  }
}
