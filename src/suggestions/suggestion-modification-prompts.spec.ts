import {
  buildModificationSystemPrompt,
  buildModificationUserPrompt,
} from './suggestion-modification-prompts';
import type { LinearTeamMember } from './suggestion.types';

function createSuggestionRow() {
  return {
    id: 'sug_123',
    organizationId: 'org_123',
    suggestedTitle: 'Ship release',
    suggestedDescription: 'Notes',
    suggestedPriority: 'MEDIUM' as const,
    suggestedDueDate: null,
    rawDueDateExpression: null,
    suggestedAssigneeName: null,
    suggestedAssigneeLinearId: null,
  };
}

describe('suggestion-modification-prompts', () => {
  it('includes roster members with linear ids in the user prompt', () => {
    const roster: LinearTeamMember[] = [
      {
        linearUserId: 'lin_alice',
        displayName: 'Alice Example',
        email: 'alice@example.com',
      },
    ];

    const prompt = buildModificationUserPrompt(
      createSuggestionRow() as never,
      'Assign to Alice',
      roster,
    );

    expect(prompt).toContain('lin_alice: Alice Example <alice@example.com>');
    expect(prompt).toContain('Linear default-team roster');
  });

  it('documents unresolved assignee handling in the system prompt', () => {
    const system = buildModificationSystemPrompt();

    expect(system).toContain('unresolved');
    expect(system).toContain('linearUserId');
  });
});
