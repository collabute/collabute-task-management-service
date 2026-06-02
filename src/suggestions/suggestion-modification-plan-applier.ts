import { BadRequestException, Injectable } from '@nestjs/common';
import { resolveDate } from './date-resolver';
import { dateChanged, normalizeTextValue } from './suggestion-editable-field-diff';
import type {
  EditableSuggestionRecord,
  SuggestionModificationApplyResult,
  SuggestionModificationPlan,
} from './suggestion-modification-plan.schema';
import { SuggestionAssigneeResolutionService } from './suggestion-assignee-resolution.service';
import { LinearTeamRosterLoader } from './linear-team-roster.loader';
import type { taskSuggestions } from '../database/schema';
import type { LinearTeamMember } from './suggestion.types';

type SuggestionRow = typeof taskSuggestions.$inferSelect;

type ResolvedDueDate = {
  date: Date;
  expression: string | null;
};

function isIsoDateString(value: string): boolean {
  return /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value);
}

function resolveDueDateFromOperation(
  operation: Extract<SuggestionModificationPlan['dueDate'], { op: 'set' }>,
): ResolvedDueDate {
  const value = operation.value?.trim();
  if (value) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return {
        date: parsed,
        expression: isIsoDateString(value) ? (operation.expression?.trim() ?? null) : value,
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

function shouldPreserveExistingDueDate(
  suggestion: SuggestionRow,
  next: ResolvedDueDate,
): boolean {
  return (
    !dateChanged(suggestion.suggestedDueDate, next.date) &&
    normalizeTextValue(suggestion.rawDueDateExpression) === normalizeTextValue(next.expression)
  );
}

function buildSafetyNetClarification(
  requestedName: string,
): SuggestionModificationApplyResult {
  return {
    kind: 'clarification',
    clarification: {
      type: 'assignee_not_in_linear',
      requestedName,
      message: `"${requestedName}" is not on your Linear default team. Add them in Linear or choose another assignee from your team roster.`,
    },
  };
}

@Injectable()
export class SuggestionModificationPlanApplier {
  constructor(
    private readonly assigneeResolution: SuggestionAssigneeResolutionService,
    private readonly rosterLoader: LinearTeamRosterLoader,
  ) {}

  async applyPlan(
    suggestion: SuggestionRow,
    plan: SuggestionModificationPlan,
    context: {
      organizationId: string;
      userId: string;
      roster: LinearTeamMember[];
    },
  ): Promise<SuggestionModificationApplyResult> {
    if (plan.assignee.op === 'unresolved') {
      return {
        kind: 'clarification',
        clarification: {
          type: 'assignee_not_in_linear',
          requestedName: plan.assignee.requestedName,
          message: plan.assignee.message,
        },
      };
    }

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

    if (plan.dueDate.op === 'clear') {
      nextFields.suggestedDueDate = null;
      nextFields.rawDueDateExpression = null;
    } else if (plan.dueDate.op === 'set') {
      const resolvedDueDate = resolveDueDateFromOperation(plan.dueDate);
      if (!shouldPreserveExistingDueDate(suggestion, resolvedDueDate)) {
        nextFields.suggestedDueDate = resolvedDueDate.date;
        nextFields.rawDueDateExpression = resolvedDueDate.expression;
      }
    }

    if (plan.assignee.op === 'clear') {
      nextFields.suggestedAssigneeId = null;
      nextFields.suggestedAssigneeLinearId = null;
      nextFields.suggestedAssigneeName = null;
    } else if (plan.assignee.op === 'self') {
      const resolved = await this.assigneeResolution.resolveSelfAssignee(
        context.organizationId,
        context.userId,
      );
      nextFields.suggestedAssigneeId = resolved.platformUserId;
      nextFields.suggestedAssigneeLinearId = resolved.linearUserId;
      nextFields.suggestedAssigneeName = resolved.displayName;
    } else if (plan.assignee.op === 'set') {
      const rosterMember = this.rosterLoader.findRosterMember(
        context.roster,
        plan.assignee.linearUserId,
      );
      if (!rosterMember) {
        return buildSafetyNetClarification(plan.assignee.linearUserId);
      }

      const resolved = await this.assigneeResolution.resolveRosterAssignee(
        context.organizationId,
        context.roster,
        plan.assignee.linearUserId,
      );
      nextFields.suggestedAssigneeId = resolved.platformUserId;
      nextFields.suggestedAssigneeLinearId = resolved.linearUserId;
      nextFields.suggestedAssigneeName = resolved.displayName;
    }

    return { kind: 'fields', fields: nextFields };
  }
}
