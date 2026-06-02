import type { taskSuggestions } from '../database/schema';
import type { EditableSuggestionRecord } from './suggestion-modification-plan.schema';

type SuggestionRow = typeof taskSuggestions.$inferSelect;

export function normalizeTextValue(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const normalized = value.trim().toLowerCase().replace(/[-–—]+/g, ' ');
  return normalized.length > 0 ? normalized : null;
}

export function dateChanged(left: Date | null, right: Date | null): boolean {
  if (left === null && right === null) {
    return false;
  }

  if (left === null || right === null) {
    return true;
  }

  return left.getTime() !== right.getTime();
}

export function getChangeFlags(current: SuggestionRow, next: EditableSuggestionRecord) {
  return {
    titleModified: (current.suggestedTitle ?? null) !== (next.suggestedTitle ?? null),
    descriptionModified:
      (current.suggestedDescription ?? null) !== (next.suggestedDescription ?? null),
    priorityModified: (current.suggestedPriority ?? null) !== (next.suggestedPriority ?? null),
    dueDateModified:
      dateChanged(current.suggestedDueDate, next.suggestedDueDate) ||
      (current.rawDueDateExpression ?? null) !== (next.rawDueDateExpression ?? null),
    assigneeModified:
      (current.suggestedAssigneeLinearId ?? null) !== (next.suggestedAssigneeLinearId ?? null),
  };
}
