import type { taskSuggestions } from '../database/schema';
import type { LinearTeamMember } from './suggestion.types';

type SuggestionRow = typeof taskSuggestions.$inferSelect;

function formatRosterLine(member: LinearTeamMember): string {
  const email = member.email ? ` <${member.email}>` : '';
  return `- ${member.linearUserId}: ${member.displayName}${email}`;
}

export function buildModificationSystemPrompt(): string {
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
- Do not invent details the user did not request.
- For due dates with op="set", always include both value and expression strings. Use value as an ISO timestamp when a concrete date is clear and set expression to "". Use expression for relative phrases like "next Friday" or "tomorrow" and set value to "".

Assignee rules:
- The user message includes the Linear default-team roster with linearUserId values.
- Use assignee.op="keep" unless the user explicitly asks to change who owns the task.
- Use assignee.op="self" only when the user clearly means the current authenticated user.
- Use assignee.op="set" with linearUserId from the roster when assigning to a team member who appears in the roster.
- If the user names someone who is NOT in the roster, use assignee.op="unresolved" with requestedName and a polite message asking whether they want to add that person to their Linear workspace or choose a different assignee from the roster. Do not use assignee.op="set" with an id that is not listed in the roster.
- When assignee.op is "unresolved", keep all other fields as "keep" (do not apply partial edits in the same response).

Return only the structured object.`;
}

export function buildModificationUserPrompt(
  suggestion: SuggestionRow,
  prompt: string,
  roster: LinearTeamMember[],
): string {
  const rosterSection =
    roster.length > 0
      ? roster.map(formatRosterLine).join('\n')
      : '- (no Linear team members available)';

  return `User instruction:
${prompt}

Current suggestion fields:
- title: ${suggestion.suggestedTitle ?? 'none'}
- description: ${suggestion.suggestedDescription ?? 'none'}
- priority: ${suggestion.suggestedPriority ?? 'none'}
- dueDateCanonical: ${suggestion.suggestedDueDate?.toISOString() ?? 'none'}
- dueDateExpressionContext: ${suggestion.rawDueDateExpression ?? 'none'}
- assignee: ${suggestion.suggestedAssigneeName ?? 'none'}
- assigneeLinearUserId: ${suggestion.suggestedAssigneeLinearId ?? 'none'}

Linear default-team roster (use linearUserId for assignee.op="set"):
${rosterSection}

Only return operations for the editable fields.`;
}
