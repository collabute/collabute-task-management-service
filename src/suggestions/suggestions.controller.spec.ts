import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { RequestUser } from '../common/decorators/current-user.decorator';
import type { SuggestionWithDetails } from './suggestion.types';

jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock_cuid',
  init: () => () => 'mock_cuid',
  getConstants: () => ({}),
  isCuid: () => true,
}));

let SuggestionsController: typeof import('./suggestions.controller').SuggestionsController;

function createSuggestionDetails(
  overrides: Partial<SuggestionWithDetails> = {},
): SuggestionWithDetails {
  return {
    id: 'sug_123',
    type: 'CREATE_TASK',
    status: 'PENDING',
    title: 'Create release task',
    description: 'AI suggested task',
    confidence: 0.88,
    sourceType: 'meeting',
    sourceMeetingId: 'meeting_123',
    sourceSegmentId: null,
    sourceStartTime: null,
    sourceEndTime: null,
    sourceContext: 'Ship the release by tomorrow.',
    suggestedTitle: 'Ship release by April 20',
    suggestedDescription: 'Prepare the release notes and ship it.',
    suggestedPriority: 'HIGH',
    suggestedDueDate: new Date('2026-04-20T17:00:00.000Z'),
    targetExternalTaskId: null,
    proposedChanges: null,
    providerType: 'LINEAR',
    connectionId: 'conn_123',
    targetProjectId: 'team_123',
    expiresAt: new Date('2026-03-30T00:00:00.000Z'),
    createdAt: new Date('2026-03-23T09:00:00.000Z'),
    confidenceFactors: null,
    suggestedAssigneeLinearId: 'lin_123',
    suggestedAssigneeName: 'Alice Example',
    rawDueDateExpression: 'April 20',
    lastModifiedAt: new Date('2026-03-23T09:00:00.000Z'),
    lastModificationPrompt: 'This task due date should set to April 20',
    revisionCount: 2,
    duplicateOf: null,
    duplicateIndicator: null,
    relatedExternalTaskIds: null,
    relatedExternalTaskKeys: null,
    inferredLabels: null,
    triageTier: 'critical',
    triageReason: 'Important customer deliverable',
    triageScore: 0.91,
    triagedAt: new Date('2026-03-23T09:00:00.000Z'),
    ...overrides,
  };
}

describe('SuggestionsController modify endpoints', () => {
  let controller: InstanceType<typeof SuggestionsController>;
  let modifierService: {
    modify: jest.Mock;
  };

  beforeAll(async () => {
    ({ SuggestionsController } = await import('./suggestions.controller'));
  });

  beforeEach(() => {
    modifierService = {
      modify: jest.fn(),
    };

    controller = new SuggestionsController(
      {} as never,
      {} as never,
      {} as never,
      modifierService as never,
      {} as never,
      {} as never,
      { isAvailable: jest.fn().mockReturnValue(false) } as never,
      {} as never,
    );
  });

  const currentUser: RequestUser = {
    id: 'user_123',
    organizationId: 'org_123',
    role: 'member',
    permissions: [],
  };

  it('uses the authenticated user when modifying a suggestion', async () => {
    const suggestion = createSuggestionDetails();
    modifierService.modify.mockResolvedValue({ suggestion });

    const result = await controller.modify('sug_123', currentUser, {
      userId: 'spoofed_user',
      prompt: 'This task due date should set to April 20',
    });

    expect(modifierService.modify).toHaveBeenCalledWith({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      prompt: 'This task due date should set to April 20',
    });
    expect(result).toEqual({ suggestion });
  });

  it('returns clarification metadata when modify needs assignee follow-up', async () => {
    const suggestion = createSuggestionDetails();
    modifierService.modify.mockResolvedValue({
      suggestion,
      clarification: {
        type: 'assignee_not_in_linear',
        requestedName: 'Bob Unknown',
        message: 'Bob Unknown is not on your Linear team.',
      },
    });

    const result = await controller.modify('sug_123', currentUser, {
      prompt: 'Assign to Bob Unknown',
    });

    expect(result).toEqual({
      suggestion,
      clarification: {
        type: 'assignee_not_in_linear',
        requestedName: 'Bob Unknown',
        message: 'Bob Unknown is not on your Linear team.',
      },
    });
  });

  it('supports the PATCH /suggestions/:id alias route', async () => {
    const suggestion = createSuggestionDetails({ revisionCount: 3 });
    modifierService.modify.mockResolvedValue({ suggestion });

    const result = await controller.updateSuggestion('sug_123', currentUser, {
      userId: 'spoofed_user',
      prompt: 'Change the title',
    });

    expect(modifierService.modify).toHaveBeenCalledWith({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      prompt: 'Change the title',
    });
    expect(result).toEqual({ suggestion });
  });

  it('rejects missing user context', async () => {
    await expect(
      controller.modify('sug_123', undefined, {
        prompt: 'Change the title',
      }),
    ).rejects.toThrow(new BadRequestException('Missing user context'));
  });

  it('rejects missing prompt', async () => {
    await expect(
      controller.modify('sug_123', currentUser, {
        prompt: '   ',
      }),
    ).rejects.toThrow(new BadRequestException('Prompt is required'));
  });

  it('rejects requests without organization context even if a body userId is supplied', async () => {
    await expect(
      controller.modify('sug_123', undefined, {
        userId: 'spoofed_user',
        prompt: 'Change the title',
      }),
    ).rejects.toThrow(new BadRequestException('Missing organization context'));
  });

  it('propagates not found errors from the modifier service', async () => {
    modifierService.modify.mockRejectedValue(new NotFoundException('Suggestion sug_123 not found'));

    await expect(
      controller.modify('sug_123', currentUser, {
        prompt: 'Change the title',
      }),
    ).rejects.toThrow(new NotFoundException('Suggestion sug_123 not found'));
  });

  it('propagates conflict errors for non-pending suggestions', async () => {
    modifierService.modify.mockRejectedValue(
      new ConflictException('Suggestion is not pending (status: APPROVED)'),
    );

    await expect(
      controller.modify('sug_123', currentUser, {
        prompt: 'Change the title',
      }),
    ).rejects.toThrow(new ConflictException('Suggestion is not pending (status: APPROVED)'));
  });

  it('propagates AI availability failures', async () => {
    modifierService.modify.mockRejectedValue(
      new ServiceUnavailableException(
        'AI suggestion editing is unavailable right now. Please try again later.',
      ),
    );

    await expect(
      controller.modify('sug_123', currentUser, {
        prompt: 'Change the title',
      }),
    ).rejects.toThrow(
      new ServiceUnavailableException(
        'AI suggestion editing is unavailable right now. Please try again later.',
      ),
    );
  });
});
