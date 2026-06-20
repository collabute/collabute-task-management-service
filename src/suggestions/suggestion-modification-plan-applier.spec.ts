import { SuggestionModificationPlanApplier } from './suggestion-modification-plan-applier';
import { SuggestionAssigneeResolutionService } from './suggestion-assignee-resolution.service';
import { LinearTeamRosterLoader } from './linear-team-roster.loader';

function createSuggestionRow() {
  return {
    id: 'sug_123',
    organizationId: 'org_123',
    suggestedTitle: 'Ship release',
    suggestedDescription: 'Notes',
    suggestedPriority: 'MEDIUM' as const,
    suggestedDueDate: null,
    rawDueDateExpression: null,
    suggestedAssigneeId: null,
    suggestedAssigneeLinearId: null,
    suggestedAssigneeName: null,
  };
}

describe('SuggestionModificationPlanApplier', () => {
  const roster = [
    {
      linearUserId: 'lin_alice',
      displayName: 'Alice Example',
      email: 'alice@example.com',
    },
  ];

  let applier: SuggestionModificationPlanApplier;
  let assigneeResolution: {
    resolveSelfAssignee: jest.Mock;
    resolveRosterAssignee: jest.Mock;
  };
  let rosterLoader: { findRosterMember: jest.Mock };

  beforeEach(() => {
    assigneeResolution = {
      resolveSelfAssignee: jest.fn(),
      resolveRosterAssignee: jest.fn(),
    };
    rosterLoader = {
      findRosterMember: jest.fn(
        (members: typeof roster, id: string) =>
          members.find((member) => member.linearUserId === id),
      ),
    };

    applier = new SuggestionModificationPlanApplier(
      assigneeResolution as never,
      rosterLoader as never,
    );
  });

  it('returns clarification for unresolved assignee operations', async () => {
    const result = await applier.applyPlan(
      createSuggestionRow() as never,
      {
        title: { op: 'keep' },
        description: { op: 'keep' },
        priority: { op: 'keep' },
        dueDate: { op: 'keep' },
        assignee: {
          op: 'unresolved',
          requestedName: 'Bob Unknown',
          message: 'Bob Unknown is not on your Linear team.',
        },
      },
      { organizationId: 'org_123', userId: 'user_123', roster },
    );

    expect(result).toEqual({
      kind: 'clarification',
      clarification: {
        type: 'assignee_not_in_linear',
        requestedName: 'Bob Unknown',
        message: 'Bob Unknown is not on your Linear team.',
      },
    });
  });

  it('applies title updates from the AI plan', async () => {
    const result = await applier.applyPlan(
      createSuggestionRow() as never,
      {
        title: { op: 'set', value: 'New title' },
        description: { op: 'keep' },
        priority: { op: 'keep' },
        dueDate: { op: 'keep' },
        assignee: { op: 'keep' },
      },
      { organizationId: 'org_123', userId: 'user_123', roster },
    );

    expect(result).toEqual({
      kind: 'fields',
      fields: expect.objectContaining({
        suggestedTitle: 'New title',
      }),
    });
  });

  it('resolves roster assignees by linearUserId', async () => {
    assigneeResolution.resolveRosterAssignee.mockResolvedValue({
      linearUserId: 'lin_alice',
      displayName: 'Alice Example',
      platformUserId: 'user_alice',
    });

    const result = await applier.applyPlan(
      createSuggestionRow() as never,
      {
        title: { op: 'keep' },
        description: { op: 'keep' },
        priority: { op: 'keep' },
        dueDate: { op: 'keep' },
        assignee: { op: 'set', linearUserId: 'lin_alice' },
      },
      { organizationId: 'org_123', userId: 'user_123', roster },
    );

    expect(assigneeResolution.resolveRosterAssignee).toHaveBeenCalledWith(
      'org_123',
      roster,
      'lin_alice',
    );
    expect(result).toEqual({
      kind: 'fields',
      fields: expect.objectContaining({
        suggestedAssigneeLinearId: 'lin_alice',
        suggestedAssigneeName: 'Alice Example',
        suggestedAssigneeId: 'user_alice',
      }),
    });
  });
});
