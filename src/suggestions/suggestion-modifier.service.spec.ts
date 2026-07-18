import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { LinearTeamMember } from './suggestion.types';
import type { SuggestionWithDetails } from './suggestion.types';

jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock_cuid',
  init: () => () => 'mock_cuid',
  getConstants: () => ({}),
  isCuid: () => true,
}));

let SuggestionModifierService: typeof import('./suggestion-modifier.service').SuggestionModifierService;
let LinearTeamRosterLoader: typeof import('./linear-team-roster.loader').LinearTeamRosterLoader;
let SuggestionAssigneeResolutionService: typeof import('./suggestion-assignee-resolution.service').SuggestionAssigneeResolutionService;
let SuggestionModificationPlanApplier: typeof import('./suggestion-modification-plan-applier').SuggestionModificationPlanApplier;
let SuggestionModificationPlanGeneratorService: typeof import('./suggestion-modification-plan-generator.service').SuggestionModificationPlanGeneratorService;

function createDbMock() {
  const selectLimit = jest.fn();
  const selectWhere = jest.fn(() => ({ limit: selectLimit }));
  const selectFrom = jest.fn(() => ({ where: selectWhere }));
  const select = jest.fn(() => ({ from: selectFrom }));

  const updateWhere = jest.fn().mockResolvedValue({ rowCount: 1 });
  const updateSet = jest.fn(() => ({ where: updateWhere }));
  const update = jest.fn(() => ({ set: updateSet }));

  const insertValues = jest.fn().mockResolvedValue(undefined);
  const insert = jest.fn(() => ({ values: insertValues }));

  return {
    db: {
      select,
      update,
      insert,
    },
    mocks: {
      insertValues,
      selectLimit,
      updateSet,
      updateWhere,
    },
  };
}

function createSuggestion(
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    id: 'sug_123',
    type: 'CREATE_TASK',
    status: 'PENDING',
    sourceType: 'meeting',
    sourceMeetingId: 'meeting_123',
    sourceSegmentId: null,
    sourceContext: 'Ship the release by tomorrow.',
    title: 'Create release task',
    description: 'AI suggested task',
    suggestedTitle: 'Ship release',
    suggestedDescription: 'Prepare the release notes and ship it.',
    suggestedPriority: 'MEDIUM',
    suggestedDueDate: null,
    suggestedAssigneeId: null,
    targetExternalTaskId: null,
    targetInternalTaskId: null,
    proposedChanges: null,
    confidence: 0.88,
    confidenceFactors: null,
    suggestedAssigneeLinearId: null,
    suggestedAssigneeName: null,
    rawDueDateExpression: null,
    lastModifiedAt: null,
    lastModificationPrompt: null,
    revisionCount: 0,
    duplicateOf: null,
    duplicateIndicator: null,
    relatedExternalTaskIds: null,
    relatedExternalTaskKeys: null,
    inferredLabels: null,
    triageTier: 'critical',
    triageReason: 'Important customer deliverable',
    triageScore: 0.9,
    triagedAt: null,
    providerType: 'LINEAR',
    connectionId: 'conn_123',
    targetProjectId: 'team_123',
    reviewedAt: null,
    reviewedByUserId: null,
    rejectionReason: null,
    executedAt: null,
    executionResult: null,
    expiresAt: new Date('2026-03-30T00:00:00.000Z'),
    createdAt: new Date('2026-03-23T09:00:00.000Z'),
    updatedAt: new Date('2026-03-23T09:00:00.000Z'),
    organizationId: 'org_123',
    createdForUserId: 'user_123',
    ...overrides,
  };
}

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
    suggestedTitle: 'Ship release',
    suggestedDescription: 'Prepare the release notes and ship it.',
    suggestedPriority: 'MEDIUM',
    suggestedDueDate: null,
    targetExternalTaskId: null,
    proposedChanges: null,
    providerType: 'LINEAR',
    connectionId: 'conn_123',
    targetProjectId: 'team_123',
    expiresAt: new Date('2026-03-30T00:00:00.000Z'),
    createdAt: new Date('2026-03-23T09:00:00.000Z'),
    confidenceFactors: null,
    suggestedAssigneeLinearId: null,
    suggestedAssigneeName: null,
    rawDueDateExpression: null,
    lastModifiedAt: null,
    lastModificationPrompt: null,
    revisionCount: 0,
    duplicateOf: null,
    duplicateIndicator: null,
    relatedExternalTaskIds: null,
    relatedExternalTaskKeys: null,
    inferredLabels: null,
    triageTier: 'critical',
    triageReason: 'Important customer deliverable',
    triageScore: 0.9,
    triagedAt: null,
    ...overrides,
  };
}

describe('SuggestionModifierService', () => {
  let service: InstanceType<typeof SuggestionModifierService>;
  let aiService: {
    generateStructuredOutput: jest.Mock;
    isAvailable: jest.Mock;
  };
  let contextPublisher: {
    publishSuggestionReviewed: jest.Mock;
  };
  let drizzle: ReturnType<typeof createDbMock>;
  let linearApi: {
    getWorkspaceStatus: jest.Mock;
    listTeamMembers: jest.Mock;
  };
  let linearUserMatcher: {
    findLinearUserByPlatformUser: jest.Mock;
    findPlatformUserByLinearUser: jest.Mock;
    findCachedLinearIdentityByPlatformUser: jest.Mock;
    listCachedOrgLinearUsers: jest.Mock;
  };
  let suggestionsService: {
    getById: jest.Mock;
  };
  let triageService: {
    triageSuggestions: jest.Mock;
  };

  beforeAll(async () => {
    ({ SuggestionModifierService } = await import('./suggestion-modifier.service'));
    ({ LinearTeamRosterLoader } = await import('./linear-team-roster.loader'));
    ({ SuggestionAssigneeResolutionService } =
      await import('./suggestion-assignee-resolution.service'));
    ({ SuggestionModificationPlanApplier } =
      await import('./suggestion-modification-plan-applier'));
    ({ SuggestionModificationPlanGeneratorService } =
      await import('./suggestion-modification-plan-generator.service'));
  });

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-03-23T09:00:00.000Z'));

    aiService = {
      generateStructuredOutput: jest.fn(),
      isAvailable: jest.fn().mockReturnValue(true),
    };
    contextPublisher = {
      publishSuggestionReviewed: jest.fn().mockResolvedValue(undefined),
    };
    drizzle = createDbMock();
    linearApi = {
      getWorkspaceStatus: jest.fn(),
      listTeamMembers: jest.fn(),
    };
    linearUserMatcher = {
      findLinearUserByPlatformUser: jest.fn(),
      findPlatformUserByLinearUser: jest.fn(),
      findCachedLinearIdentityByPlatformUser: jest.fn(),
      listCachedOrgLinearUsers: jest.fn().mockResolvedValue([]),
    };
    suggestionsService = {
      getById: jest.fn(),
    };
    triageService = {
      triageSuggestions: jest.fn().mockResolvedValue(undefined),
    };

    linearApi.getWorkspaceStatus.mockResolvedValue({
      isConnected: true,
      defaultTeamId: 'team_123',
    });
    linearApi.listTeamMembers.mockResolvedValue([]);

    const rosterLoader = new LinearTeamRosterLoader(linearApi as never, linearUserMatcher as never);
    const assigneeResolution = new SuggestionAssigneeResolutionService(
      linearUserMatcher as never,
      rosterLoader,
    );
    const planApplier = new SuggestionModificationPlanApplier(assigneeResolution, rosterLoader);
    const planGenerator = new SuggestionModificationPlanGeneratorService(aiService as never);

    service = new SuggestionModifierService(
      aiService as never,
      contextPublisher as never,
      drizzle as never,
      linearUserMatcher as never,
      planApplier,
      planGenerator,
      rosterLoader,
      suggestionsService as never,
      triageService as never,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('rewrites the title, stores revision metadata, and retriages the suggestion', async () => {
    const suggestion = createSuggestion();
    const updatedSuggestion = createSuggestionDetails({
      suggestedTitle: 'Ship release by April 20',
      lastModifiedAt: new Date('2026-03-23T09:00:00.000Z'),
      lastModificationPrompt: 'Set the title to Ship release by April 20',
      revisionCount: 1,
    });

    drizzle.mocks.selectLimit.mockResolvedValue([suggestion]);
    aiService.generateStructuredOutput.mockResolvedValue({
      title: { op: 'set', value: 'Ship release by April 20' },
      description: { op: 'keep' },
      priority: { op: 'keep' },
      dueDate: { op: 'keep' },
      assignee: { op: 'keep' },
    });
    suggestionsService.getById.mockResolvedValue(updatedSuggestion);

    const result = await service.modify({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      prompt: 'Set the title to Ship release by April 20',
    });

    expect(result.suggestion).toBe(updatedSuggestion);
    expect(drizzle.mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        suggestedTitle: 'Ship release by April 20',
        lastModifiedAt: new Date('2026-03-23T09:00:00.000Z'),
        lastModificationPrompt: 'Set the title to Ship release by April 20',
        revisionCount: 1,
      }),
    );
    expect(drizzle.mocks.insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'modified',
        actorUserId: 'user_123',
        metadata: expect.objectContaining({
          prompt: 'Set the title to Ship release by April 20',
          revisionCount: 1,
          changes: expect.objectContaining({
            titleModified: true,
            descriptionModified: false,
            priorityModified: false,
            dueDateModified: false,
            assigneeModified: false,
          }),
        }),
      }),
    );
    expect(triageService.triageSuggestions).toHaveBeenCalledWith(['sug_123'], 'org_123');
    expect(contextPublisher.publishSuggestionReviewed).toHaveBeenCalledWith(
      expect.objectContaining({
        suggestionId: 'sug_123',
        action: 'modified',
        modifications: expect.objectContaining({
          titleModified: true,
        }),
      }),
    );
  });

  it('retries the initial suggestion load after a transient database failure', async () => {
    jest.useRealTimers();

    const suggestion = createSuggestion();
    const updatedSuggestion = createSuggestionDetails({
      suggestedTitle: 'Ship release by April 20',
      lastModifiedAt: new Date('2026-03-23T09:00:00.000Z'),
      lastModificationPrompt: 'Set the title to Ship release by April 20',
      revisionCount: 1,
    });

    drizzle.mocks.selectLimit
      .mockRejectedValueOnce(
        Object.assign(new Error('connection reset while loading task_suggestions'), {
          code: 'ECONNRESET',
        }),
      )
      .mockResolvedValueOnce([suggestion]);
    aiService.generateStructuredOutput.mockResolvedValue({
      title: { op: 'set', value: 'Ship release by April 20' },
      description: { op: 'keep' },
      priority: { op: 'keep' },
      dueDate: { op: 'keep' },
      assignee: { op: 'keep' },
    });
    suggestionsService.getById.mockResolvedValue(updatedSuggestion);

    const result = await service.modify({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      prompt: 'Set the title to Ship release by April 20',
    });

    expect(result.suggestion).toBe(updatedSuggestion);
    expect(drizzle.mocks.selectLimit).toHaveBeenCalledTimes(2);

    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-03-23T09:00:00.000Z'));
  });

  it('resolves and stores a new due date from the AI plan', async () => {
    const suggestion = createSuggestion();
    const updatedSuggestion = createSuggestionDetails({
      suggestedDueDate: new Date('2026-03-24T13:00:00.000Z'),
      rawDueDateExpression: 'tomorrow',
      lastModifiedAt: new Date('2026-03-23T09:00:00.000Z'),
      lastModificationPrompt: 'Move the due date to tomorrow',
      revisionCount: 1,
    });

    drizzle.mocks.selectLimit.mockResolvedValue([suggestion]);
    aiService.generateStructuredOutput.mockResolvedValue({
      title: { op: 'keep' },
      description: { op: 'keep' },
      priority: { op: 'keep' },
      dueDate: { op: 'set', value: '', expression: 'tomorrow' },
      assignee: { op: 'keep' },
    });
    suggestionsService.getById.mockResolvedValue(updatedSuggestion);

    await service.modify({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      prompt: 'Move the due date to tomorrow',
    });

    expect(drizzle.mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        suggestedDueDate: new Date('2026-03-24T13:00:00.000Z'),
        rawDueDateExpression: 'tomorrow',
      }),
    );
  });

  it('resolves fuzzy month phrases when the prompt explicitly changes the due date', async () => {
    const suggestion = createSuggestion();
    const updatedSuggestion = createSuggestionDetails({
      suggestedDueDate: new Date('2026-04-15T13:00:00.000Z'),
      rawDueDateExpression: 'mid-April 2026',
      lastModifiedAt: new Date('2026-03-23T09:00:00.000Z'),
      lastModificationPrompt: 'Move the due date to mid-April 2026',
      revisionCount: 1,
    });

    drizzle.mocks.selectLimit.mockResolvedValue([suggestion]);
    aiService.generateStructuredOutput.mockResolvedValue({
      title: { op: 'keep' },
      description: { op: 'keep' },
      priority: { op: 'keep' },
      dueDate: { op: 'set', value: '', expression: 'mid-April 2026' },
      assignee: { op: 'keep' },
    });
    suggestionsService.getById.mockResolvedValue(updatedSuggestion);

    await service.modify({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      prompt: 'Move the due date to mid-April 2026',
    });

    expect(drizzle.mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        suggestedDueDate: new Date('2026-04-15T13:00:00.000Z'),
        rawDueDateExpression: 'mid-April 2026',
      }),
    );
  });

  it('clears an existing due date and expression when requested', async () => {
    const suggestion = createSuggestion({
      suggestedDueDate: new Date('2026-04-20T17:00:00.000Z'),
      rawDueDateExpression: 'April 20',
      revisionCount: 2,
    });
    const updatedSuggestion = createSuggestionDetails({
      suggestedDueDate: null,
      rawDueDateExpression: null,
      lastModifiedAt: new Date('2026-03-23T09:00:00.000Z'),
      lastModificationPrompt: 'Remove the due date',
      revisionCount: 3,
    });

    drizzle.mocks.selectLimit.mockResolvedValue([suggestion]);
    aiService.generateStructuredOutput.mockResolvedValue({
      title: { op: 'keep' },
      description: { op: 'keep' },
      priority: { op: 'keep' },
      dueDate: { op: 'clear' },
      assignee: { op: 'keep' },
    });
    suggestionsService.getById.mockResolvedValue(updatedSuggestion);

    await service.modify({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      prompt: 'Remove the due date',
    });

    expect(drizzle.mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        suggestedDueDate: null,
        rawDueDateExpression: null,
        revisionCount: 3,
      }),
    );
    expect(drizzle.mocks.insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          changes: expect.objectContaining({
            dueDateModified: true,
          }),
        }),
      }),
    );
  });

  it('applies due-date changes when the AI plan sets a due date', async () => {
    const updatedSuggestion = createSuggestionDetails({
      suggestedDueDate: new Date('2026-04-15T13:00:00.000Z'),
      rawDueDateExpression: 'mid-April 2026',
      revisionCount: 5,
      lastModificationPrompt: 'Move the due date to mid-April 2026',
    });

    drizzle.mocks.selectLimit.mockResolvedValue([
      createSuggestion({
        revisionCount: 4,
      }),
    ]);
    aiService.generateStructuredOutput.mockResolvedValue({
      title: { op: 'keep' },
      description: { op: 'keep' },
      priority: { op: 'keep' },
      dueDate: { op: 'set', value: '', expression: 'mid-April 2026' },
      assignee: { op: 'keep' },
    });
    suggestionsService.getById.mockResolvedValue(updatedSuggestion);

    await service.modify({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      prompt: 'Move the due date to mid-April 2026',
    });

    expect(drizzle.mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        suggestedDueDate: new Date('2026-04-15T13:00:00.000Z'),
        rawDueDateExpression: 'mid-April 2026',
      }),
    );
  });

  it('does not create a bogus revision when a fuzzy due date resolves to the current stored value', async () => {
    const currentSuggestion = createSuggestionDetails({
      suggestedDueDate: new Date('2026-04-15T13:00:00.000Z'),
      rawDueDateExpression: 'mid-April 2026',
      revisionCount: 4,
      lastModificationPrompt: 'Previous edit',
    });

    drizzle.mocks.selectLimit.mockResolvedValue([
      createSuggestion({
        suggestedDueDate: new Date('2026-04-15T13:00:00.000Z'),
        rawDueDateExpression: 'mid-April 2026',
        revisionCount: 4,
      }),
    ]);
    aiService.generateStructuredOutput.mockResolvedValue({
      title: { op: 'keep' },
      description: { op: 'keep' },
      priority: { op: 'keep' },
      dueDate: { op: 'set', value: '', expression: 'mid-April 2026' },
      assignee: { op: 'keep' },
    });
    suggestionsService.getById.mockResolvedValue(currentSuggestion);

    const result = await service.modify({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      prompt: 'Move the due date to mid-April 2026',
    });

    expect(result.suggestion).toBe(currentSuggestion);
    expect(drizzle.mocks.updateSet).not.toHaveBeenCalled();
    expect(drizzle.mocks.insertValues).not.toHaveBeenCalled();
  });

  it('resolves self-assignment through the Linear identity match', async () => {
    const suggestion = createSuggestion();
    const updatedSuggestion = createSuggestionDetails({
      suggestedAssigneeLinearId: 'lin_self',
      suggestedAssigneeName: 'Alice Example',
      lastModifiedAt: new Date('2026-03-23T09:00:00.000Z'),
      lastModificationPrompt: 'Assign this to me',
      revisionCount: 1,
    });

    drizzle.mocks.selectLimit.mockResolvedValue([suggestion]);
    aiService.generateStructuredOutput.mockResolvedValue({
      title: { op: 'keep' },
      description: { op: 'keep' },
      priority: { op: 'keep' },
      dueDate: { op: 'keep' },
      assignee: { op: 'self' },
    });
    linearUserMatcher.findCachedLinearIdentityByPlatformUser.mockResolvedValue({
      linearUserId: 'lin_self',
      displayName: 'Alice Example',
      email: 'alice@example.com',
      platformUserId: 'user_123',
    });
    linearApi.listTeamMembers.mockResolvedValue([
      {
        id: 'lin_self',
        name: 'Alice Example',
        displayName: 'Alice Example',
        email: 'alice@example.com',
        active: true,
      },
    ]);
    linearUserMatcher.findPlatformUserByLinearUser.mockResolvedValue('user_123');
    suggestionsService.getById.mockResolvedValue(updatedSuggestion);

    await service.modify({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      prompt: 'Assign this to me',
    });

    expect(linearUserMatcher.findCachedLinearIdentityByPlatformUser).toHaveBeenCalledWith(
      'org_123',
      'user_123',
    );
    expect(drizzle.mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        suggestedAssigneeLinearId: 'lin_self',
        suggestedAssigneeName: 'Alice Example',
      }),
    );
    expect(contextPublisher.publishSuggestionReviewed).toHaveBeenCalledWith(
      expect.objectContaining({
        assigneeUserId: 'user_123',
        modifications: expect.objectContaining({
          assigneeModified: true,
        }),
      }),
    );
  });

  it('resolves a named assignee from cached local identities when the Linear token is expired', async () => {
    const updatedSuggestion = createSuggestionDetails({
      suggestedAssigneeLinearId: 'lin_sadi',
      suggestedAssigneeName: 'Sadi Example',
      revisionCount: 1,
    });
    const reconnectRequired = new BadRequestException({
      code: 'LINEAR_RECONNECT_REQUIRED',
      message: 'Linear access token expired. Please reconnect your Linear workspace.',
    });
    const cachedMembers: LinearTeamMember[] = [
      {
        linearUserId: 'lin_sadi',
        displayName: 'Sadi Example',
        email: 'sadi@example.com',
        platformUserId: 'user_sadi',
      },
    ];

    drizzle.mocks.selectLimit.mockResolvedValue([createSuggestion()]);
    aiService.generateStructuredOutput.mockResolvedValue({
      title: { op: 'keep' },
      description: { op: 'keep' },
      priority: { op: 'keep' },
      dueDate: { op: 'keep' },
      assignee: { op: 'set', linearUserId: 'lin_sadi' },
    });
    linearApi.listTeamMembers.mockRejectedValue(reconnectRequired);
    linearUserMatcher.listCachedOrgLinearUsers.mockResolvedValue(cachedMembers);
    linearUserMatcher.findPlatformUserByLinearUser.mockResolvedValue('user_sadi');
    suggestionsService.getById.mockResolvedValue(updatedSuggestion);

    await service.modify({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      prompt: 'Assign this to Sadi Example',
    });

    expect(drizzle.mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        suggestedAssigneeId: 'user_sadi',
        suggestedAssigneeLinearId: 'lin_sadi',
        suggestedAssigneeName: 'Sadi Example',
      }),
    );
  });

  it('returns clarification when the assignee is not on the Linear roster', async () => {
    const currentSuggestion = createSuggestionDetails();
    drizzle.mocks.selectLimit.mockResolvedValue([createSuggestion()]);
    aiService.generateStructuredOutput.mockResolvedValue({
      title: { op: 'keep' },
      description: { op: 'keep' },
      priority: { op: 'keep' },
      dueDate: { op: 'keep' },
      assignee: {
        op: 'unresolved',
        requestedName: 'Bob Unknown',
        message:
          'Bob Unknown is not on your Linear team. Add them in Linear or choose another assignee.',
      },
    });
    suggestionsService.getById.mockResolvedValue(currentSuggestion);

    const result = await service.modify({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      prompt: 'Assign it to Bob Unknown',
    });

    expect(result.clarification).toEqual({
      type: 'assignee_not_in_linear',
      requestedName: 'Bob Unknown',
      message:
        'Bob Unknown is not on your Linear team. Add them in Linear or choose another assignee.',
    });
    expect(result.suggestion).toBe(currentSuggestion);
    expect(drizzle.mocks.updateSet).not.toHaveBeenCalled();
    expect(drizzle.mocks.insertValues).not.toHaveBeenCalled();
    expect(triageService.triageSuggestions).not.toHaveBeenCalled();
  });

  it('returns clarification when assignee id is missing from cached roster after reconnect', async () => {
    const reconnectRequired = new BadRequestException({
      code: 'LINEAR_RECONNECT_REQUIRED',
      message: 'Linear access token expired. Please reconnect your Linear workspace.',
    });
    const currentSuggestion = createSuggestionDetails();

    drizzle.mocks.selectLimit.mockResolvedValue([createSuggestion()]);
    aiService.generateStructuredOutput.mockResolvedValue({
      title: { op: 'keep' },
      description: { op: 'keep' },
      priority: { op: 'keep' },
      dueDate: { op: 'keep' },
      assignee: { op: 'set', linearUserId: 'lin_missing' },
    });
    linearApi.listTeamMembers.mockRejectedValue(reconnectRequired);
    linearUserMatcher.listCachedOrgLinearUsers.mockResolvedValue([]);
    suggestionsService.getById.mockResolvedValue(currentSuggestion);

    const result = await service.modify({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      prompt: 'Assign this to Sadi Example',
    });

    expect(result.clarification?.type).toBe('assignee_not_in_linear');
    expect(drizzle.mocks.updateSet).not.toHaveBeenCalled();
  });

  it('returns the current suggestion on a no-op edit without creating a revision', async () => {
    const currentSuggestion = createSuggestionDetails({
      revisionCount: 4,
      lastModificationPrompt: 'Previous edit',
    });

    drizzle.mocks.selectLimit.mockResolvedValue([createSuggestion({ revisionCount: 4 })]);
    aiService.generateStructuredOutput.mockResolvedValue({
      title: { op: 'keep' },
      description: { op: 'keep' },
      priority: { op: 'keep' },
      dueDate: { op: 'keep' },
      assignee: { op: 'keep' },
    });
    suggestionsService.getById.mockResolvedValue(currentSuggestion);

    const result = await service.modify({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      prompt: 'Keep it the same',
    });

    expect(result.suggestion).toBe(currentSuggestion);
    expect(drizzle.mocks.updateSet).not.toHaveBeenCalled();
    expect(drizzle.mocks.insertValues).not.toHaveBeenCalled();
    expect(triageService.triageSuggestions).not.toHaveBeenCalled();
  });

  it('rejects non-pending suggestions', async () => {
    drizzle.mocks.selectLimit.mockResolvedValue([createSuggestion({ status: 'APPROVED' })]);

    await expect(
      service.modify({
        suggestionId: 'sug_123',
        userId: 'user_123',
        organizationId: 'org_123',
        prompt: 'Change the title',
      }),
    ).rejects.toThrow(new ConflictException('Suggestion is not pending (status: APPROVED)'));
  });

  it('rejects missing suggestions', async () => {
    drizzle.mocks.selectLimit.mockResolvedValue([]);

    await expect(
      service.modify({
        suggestionId: 'missing',
        userId: 'user_123',
        organizationId: 'org_123',
        prompt: 'Change the title',
      }),
    ).rejects.toThrow(new NotFoundException('Suggestion missing not found'));
  });

  it('fails fast when AI editing is unavailable', async () => {
    aiService.isAvailable.mockReturnValue(false);

    await expect(
      service.modify({
        suggestionId: 'sug_123',
        userId: 'user_123',
        organizationId: 'org_123',
        prompt: 'Change the title',
      }),
    ).rejects.toThrow(
      new ServiceUnavailableException(
        'AI suggestion editing is unavailable right now. Please try again later.',
      ),
    );
  });

  it('treats a suggestion outside the caller organization as not found', async () => {
    drizzle.mocks.selectLimit.mockResolvedValue([]);

    await expect(
      service.modify({
        suggestionId: 'sug_123',
        userId: 'user_123',
        organizationId: 'org_other',
        prompt: 'Change the title',
      }),
    ).rejects.toThrow(new NotFoundException('Suggestion sug_123 not found'));
  });

  it('assigns by linearUserId when the AI plan selects a roster member', async () => {
    const suggestion = createSuggestion();
    const updatedSuggestion = createSuggestionDetails({
      suggestedAssigneeLinearId: 'lin_john',
      suggestedAssigneeName: 'John Example',
      revisionCount: 1,
    });

    drizzle.mocks.selectLimit.mockResolvedValue([suggestion]);
    aiService.generateStructuredOutput.mockResolvedValue({
      title: { op: 'keep' },
      description: { op: 'keep' },
      priority: { op: 'keep' },
      dueDate: { op: 'keep' },
      assignee: { op: 'set', linearUserId: 'lin_john' },
    });
    linearApi.listTeamMembers.mockResolvedValue([
      {
        id: 'lin_john',
        name: 'John Example',
        displayName: 'John Example',
        email: 'john@example.com',
        active: true,
      },
    ]);
    linearUserMatcher.findPlatformUserByLinearUser.mockResolvedValue('user_john');
    suggestionsService.getById.mockResolvedValue(updatedSuggestion);

    await service.modify({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      prompt: 'Assign it to John Example',
    });

    expect(drizzle.mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        suggestedAssigneeId: 'user_john',
        suggestedAssigneeLinearId: 'lin_john',
        suggestedAssigneeName: 'John Example',
      }),
    );
  });

  it('updates title without changing assignee when the AI plan keeps assignee', async () => {
    const updatedSuggestion = createSuggestionDetails({
      suggestedTitle: 'Ship release with more detail',
      revisionCount: 1,
    });

    drizzle.mocks.selectLimit.mockResolvedValue([createSuggestion()]);
    aiService.generateStructuredOutput.mockResolvedValue({
      title: { op: 'set', value: 'Ship release with more detail' },
      description: { op: 'keep' },
      priority: { op: 'keep' },
      dueDate: { op: 'keep' },
      assignee: { op: 'keep' },
    });
    suggestionsService.getById.mockResolvedValue(updatedSuggestion);

    await service.modify({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      prompt: 'Make the task more detailed',
    });

    expect(drizzle.mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        suggestedTitle: 'Ship release with more detail',
        suggestedAssigneeId: null,
        suggestedAssigneeLinearId: null,
        suggestedAssigneeName: null,
      }),
    );
  });

  it('rejects unsupported explicit fuzzy due-date phrases after the expanded parser is tried', async () => {
    drizzle.mocks.selectLimit.mockResolvedValue([createSuggestion()]);
    aiService.generateStructuredOutput.mockResolvedValue({
      title: { op: 'keep' },
      description: { op: 'keep' },
      priority: { op: 'keep' },
      dueDate: { op: 'set', value: '', expression: 'sometime after launch' },
      assignee: { op: 'keep' },
    });

    await expect(
      service.modify({
        suggestionId: 'sug_123',
        userId: 'user_123',
        organizationId: 'org_123',
        prompt: 'Move the due date to sometime after launch',
      }),
    ).rejects.toThrow(
      new BadRequestException('Unable to resolve due date "sometime after launch"'),
    );
  });
});
