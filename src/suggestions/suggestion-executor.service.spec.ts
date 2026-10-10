jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock_cuid',
  init: () => () => 'mock_cuid',
  getConstants: () => ({}),
  isCuid: () => true,
}));

let SuggestionExecutorService: typeof import('./suggestion-executor.service').SuggestionExecutorService;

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

function createSuggestion(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'sug_123',
    type: 'CREATE_TASK',
    status: 'PENDING',
    sourceType: 'meeting',
    sourceMeetingId: 'meeting_123',
    sourceContext: 'Ship the release by tomorrow.',
    title: 'Create release task',
    description: 'AI suggested task',
    suggestedTitle: 'Ship release by April 20',
    suggestedDescription: 'Prepare the release notes and ship it.',
    suggestedPriority: 'HIGH',
    suggestedDueDate: new Date('2026-04-20T17:00:00.000Z'),
    suggestedAssigneeId: null,
    suggestedAssigneeLinearId: 'lin_assignee_123',
    suggestedAssigneeName: 'Alice Example',
    targetExternalTaskId: null,
    targetInternalTaskId: null,
    proposedChanges: null,
    confidence: 0.88,
    confidenceFactors: null,
    rawDueDateExpression: 'April 20',
    lastModifiedAt: new Date('2026-03-23T09:00:00.000Z'),
    lastModificationPrompt: 'Set the due date and assignee',
    revisionCount: 1,
    duplicateOf: null,
    duplicateIndicator: null,
    relatedExternalTaskIds: null,
    relatedExternalTaskKeys: null,
    inferredLabels: null,
    triageTier: 'critical',
    triageReason: 'Important customer deliverable',
    triageScore: 0.91,
    triagedAt: new Date('2026-03-23T09:00:00.000Z'),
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

describe('SuggestionExecutorService', () => {
  beforeAll(async () => {
    ({ SuggestionExecutorService } = await import('./suggestion-executor.service'));
  });

  it('uses the modified suggestion assignee when approving a create suggestion', async () => {
    const drizzle = createDbMock();
    const provider = {
      createTask: jest.fn().mockResolvedValue({
        id: 'task_123',
        externalId: 'issue_123',
        externalKey: 'ENG-123',
        externalUrl: 'https://linear.app/issue/ENG-123',
        title: 'Ship release by April 20',
        description: 'Prepare the release notes and ship it.',
        status: 'TODO',
        priority: 'HIGH',
        assigneeUserId: null,
        assigneeExternalId: 'lin_assignee_123',
        assigneeName: 'Alice Example',
        assigneeAvatarUrl: null,
        reporterExternalId: null,
        dueDate: new Date('2026-04-20T17:00:00.000Z'),
        providerMetadata: {},
        externalCreatedAt: new Date('2026-03-23T09:00:00.000Z'),
        externalUpdatedAt: new Date('2026-03-23T09:00:00.000Z'),
        lastSyncedAt: new Date('2026-03-23T09:00:00.000Z'),
        syncDirection: 'outbound',
      }),
    };
    const externalTasks = {
      getProviderForSuggestion: jest.fn().mockResolvedValue({
        provider,
        connection: {
          id: 'conn_123',
          providerType: 'LINEAR',
          defaultProjectId: 'team_123',
        },
      }),
      cacheProviderTask: jest.fn().mockResolvedValue({ id: 'task_internal_123' }),
    };
    const contextPublisher = {
      publishSuggestionReviewed: jest.fn().mockResolvedValue(undefined),
    };
    const inboxClient = {
      isAvailable: jest.fn().mockReturnValue(true),
      createAndEmitNotification: jest.fn().mockResolvedValue({ id: 'notification_123' }),
    };
    const linearUserMatcher = {
      findPlatformUserByLinearUser: jest.fn().mockResolvedValue('user_assignee_123'),
    };
    const notificationGenerator = {
      generateTaskUpdateNotification: jest.fn().mockResolvedValue({
        title: 'Task approved',
        description: 'ENG-123 is ready.',
      }),
    };
    const gatewayMemory = {
      recordTrustOutcome: jest.fn().mockResolvedValue({ recorded: 1 }),
    };
    const service = new SuggestionExecutorService(
      drizzle as never,
      externalTasks as never,
      contextPublisher as never,
      inboxClient as never,
      linearUserMatcher as never,
      notificationGenerator as never,
      gatewayMemory as never,
      {
        resolveExecutionProvider: jest.fn().mockResolvedValue('LINEAR'),
      } as never,
    );

    drizzle.mocks.selectLimit.mockResolvedValue([
      createSuggestion({
        revisionCount: 0,
        lastModifiedAt: null,
        lastModificationPrompt: null,
      }),
    ]);

    const result = await service.approve({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
    });

    expect(result).toEqual({
      success: true,
      internalTaskId: 'task_internal_123',
      externalTaskId: 'issue_123',
      externalTaskKey: 'ENG-123',
      externalTaskUrl: 'https://linear.app/issue/ENG-123',
    });
    expect(provider.createTask).toHaveBeenCalledWith({
      title: 'Ship release by April 20',
      description: 'Prepare the release notes and ship it.',
      priority: 'HIGH',
      assigneeExternalId: 'lin_assignee_123',
      dueDate: new Date('2026-04-20T17:00:00.000Z'),
      projectId: 'team_123',
    });
    expect(externalTasks.cacheProviderTask).toHaveBeenCalledWith(
      'org_123',
      expect.objectContaining({ id: 'conn_123', providerType: 'LINEAR' }),
      expect.objectContaining({ externalId: 'issue_123', externalKey: 'ENG-123' }),
      // Links the ticket to the meeting moment it came from (meeting trail).
      expect.objectContaining({ meetingId: 'meeting_123', suggestionId: 'sug_123' }),
    );
    expect(drizzle.mocks.updateSet).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: 'EXECUTED',
        executedAt: expect.any(Date),
        executionResult: expect.objectContaining({
          success: true,
          internalTaskId: 'task_internal_123',
          externalTaskUrl: 'https://linear.app/issue/ENG-123',
        }),
      }),
    );
    expect(inboxClient.createAndEmitNotification).toHaveBeenCalledWith({
      userId: 'user_123',
      organizationId: 'org_123',
      category: 'TICKET_UPDATE',
      type: 'TASK_APPROVED',
      title: 'Task approved',
      description: 'ENG-123 is ready.',
      sourceType: 'EXTERNAL_TASK',
      sourceId: 'task_internal_123',
      actionUrl: undefined,
      metadata: {
        providerExternalTaskId: 'issue_123',
        providerExternalTaskKey: 'ENG-123',
        providerName: 'LINEAR',
      },
    });
    expect(contextPublisher.publishSuggestionReviewed).toHaveBeenCalledWith(
      expect.objectContaining({
        assigneeUserId: 'user_assignee_123',
      }),
    );
    expect(gatewayMemory.recordTrustOutcome).toHaveBeenCalledWith({
      userId: 'user_123',
      organizationId: 'org_123',
      outcome: 'accepted',
      actionKind: 'task_suggestion.create_task',
      surface: 'task_suggestions',
      toolRisk: 'mutate_external',
      provider: 'LINEAR',
      targetType: 'task_suggestion',
      targetId: 'sug_123',
      autoExecuted: false,
      metadata: {
        suggestionType: 'CREATE_TASK',
        sourceType: 'meeting',
        revisionCount: 0,
        modificationCount: 0,
        executedExternalTask: true,
      },
    });
    expect(drizzle.mocks.insertValues.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        originalAssigneeId: 'user_assignee_123',
        finalAssigneeId: 'user_assignee_123',
        assigneeModified: false,
      }),
    );
  });

  it('records assignee feedback when approval overrides an AI-edited assignee', async () => {
    const drizzle = createDbMock();
    const provider = {
      createTask: jest.fn().mockResolvedValue({
        id: 'task_456',
        externalId: 'issue_456',
        externalKey: 'ENG-456',
        externalUrl: 'https://linear.app/issue/ENG-456',
        title: 'Ship release by April 20',
        description: 'Prepare the release notes and ship it.',
        status: 'TODO',
        priority: 'HIGH',
        assigneeUserId: null,
        assigneeExternalId: 'lin_assignee_override',
        assigneeName: 'Sadi Example',
        assigneeAvatarUrl: null,
        reporterExternalId: null,
        dueDate: new Date('2026-04-20T17:00:00.000Z'),
        providerMetadata: {},
        externalCreatedAt: new Date('2026-03-23T09:00:00.000Z'),
        externalUpdatedAt: new Date('2026-03-23T09:00:00.000Z'),
        lastSyncedAt: new Date('2026-03-23T09:00:00.000Z'),
        syncDirection: 'outbound',
      }),
    };
    const externalTasks = {
      getProviderForSuggestion: jest.fn().mockResolvedValue({
        provider,
        connection: {
          id: 'conn_123',
          providerType: 'LINEAR',
          defaultProjectId: 'team_123',
        },
      }),
      cacheProviderTask: jest.fn().mockResolvedValue({ id: 'task_internal_456' }),
    };
    const contextPublisher = {
      publishSuggestionReviewed: jest.fn().mockResolvedValue(undefined),
    };
    const inboxClient = {
      isAvailable: jest.fn().mockReturnValue(false),
    };
    const linearUserMatcher = {
      findPlatformUserByLinearUser: jest
        .fn()
        .mockResolvedValueOnce('user_assignee_123')
        .mockResolvedValueOnce('user_sadi_123')
        .mockResolvedValueOnce('user_sadi_123'),
    };
    const notificationGenerator = {
      generateTaskUpdateNotification: jest.fn(),
    };
    const gatewayMemory = {
      recordTrustOutcome: jest.fn().mockResolvedValue({ recorded: 1 }),
    };
    const service = new SuggestionExecutorService(
      drizzle as never,
      externalTasks as never,
      contextPublisher as never,
      inboxClient as never,
      linearUserMatcher as never,
      notificationGenerator as never,
      gatewayMemory as never,
      {
        resolveExecutionProvider: jest.fn().mockResolvedValue('LINEAR'),
      } as never,
    );

    drizzle.mocks.selectLimit.mockResolvedValue([createSuggestion()]);

    const result = await service.approve({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      modifications: {
        assigneeId: 'lin_assignee_override',
      },
    });

    expect(result).toEqual({
      success: true,
      internalTaskId: 'task_internal_456',
      externalTaskId: 'issue_456',
      externalTaskKey: 'ENG-456',
      externalTaskUrl: 'https://linear.app/issue/ENG-456',
    });
    expect(provider.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        assigneeExternalId: 'lin_assignee_override',
      }),
    );
    expect(drizzle.mocks.insertValues.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        originalAssigneeId: 'user_assignee_123',
        finalAssigneeId: 'user_sadi_123',
        assigneeModified: true,
      }),
    );
    expect(contextPublisher.publishSuggestionReviewed).toHaveBeenCalledWith(
      expect.objectContaining({
        assigneeUserId: 'user_sadi_123',
        modifications: expect.objectContaining({
          assigneeModified: true,
        }),
      }),
    );
    expect(gatewayMemory.recordTrustOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'edited',
        metadata: expect.objectContaining({
          modificationCount: 1,
        }),
      }),
    );
  });

  it('records dismissed trust outcomes when rejecting suggestions', async () => {
    const drizzle = createDbMock();
    const externalTasks = {
      getProviderForSuggestion: jest.fn(),
    };
    const contextPublisher = {
      publishSuggestionReviewed: jest.fn().mockResolvedValue(undefined),
    };
    const inboxClient = {
      isAvailable: jest.fn().mockReturnValue(false),
    };
    const linearUserMatcher = {
      findPlatformUserByLinearUser: jest.fn(),
    };
    const notificationGenerator = {
      generateTaskUpdateNotification: jest.fn(),
    };
    const gatewayMemory = {
      recordTrustOutcome: jest.fn().mockResolvedValue({ recorded: 1 }),
    };
    const service = new SuggestionExecutorService(
      drizzle as never,
      externalTasks as never,
      contextPublisher as never,
      inboxClient as never,
      linearUserMatcher as never,
      notificationGenerator as never,
      gatewayMemory as never,
      {
        resolveExecutionProvider: jest.fn().mockResolvedValue('LINEAR'),
      } as never,
    );

    drizzle.mocks.selectLimit.mockResolvedValue([createSuggestion({ revisionCount: 0 })]);

    await service.reject({
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
      reason: 'Not needed',
    });

    expect(gatewayMemory.recordTrustOutcome).toHaveBeenCalledWith({
      userId: 'user_123',
      organizationId: 'org_123',
      outcome: 'dismissed',
      actionKind: 'task_suggestion.create_task',
      surface: 'task_suggestions',
      toolRisk: 'mutate_external',
      provider: 'LINEAR',
      targetType: 'task_suggestion',
      targetId: 'sug_123',
      autoExecuted: false,
      metadata: {
        suggestionType: 'CREATE_TASK',
        sourceType: 'meeting',
        revisionCount: 0,
        rejectionProvided: true,
      },
    });
    expect(contextPublisher.publishSuggestionReviewed).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'rejected',
        rejectionReason: 'Not needed',
      }),
    );
  });

  it('does not turn a completed provider create into a retryable failure when cache linkage fails', async () => {
    const providerTask = {
      id: 'provider_task_789',
      externalId: 'issue_789',
      externalKey: 'ENG-789',
      externalUrl: 'https://linear.app/issue/ENG-789',
      title: 'Ship release by April 20',
      description: 'Prepare the release notes and ship it.',
      status: 'TODO',
      priority: 'HIGH',
      assigneeUserId: null,
      assigneeExternalId: 'lin_assignee_123',
      assigneeName: 'Alice Example',
      assigneeAvatarUrl: null,
      reporterExternalId: null,
      dueDate: new Date('2026-04-20T17:00:00.000Z'),
      providerMetadata: {},
      externalCreatedAt: new Date('2026-03-23T09:00:00.000Z'),
      externalUpdatedAt: new Date('2026-03-23T09:00:00.000Z'),
      lastSyncedAt: new Date('2026-03-23T09:00:00.000Z'),
      syncDirection: 'outbound',
      projectId: 'team_123',
    } as const;
    const provider = {
      createTask: jest.fn().mockResolvedValue(providerTask),
    };
    const connection = {
      id: 'conn_123',
      providerType: 'LINEAR',
      defaultProjectId: 'team_123',
    };
    const externalTasks = {
      getProviderForSuggestion: jest.fn().mockResolvedValue({ provider, connection }),
      cacheProviderTask: jest.fn().mockRejectedValue(new Error('database unavailable')),
      syncFromProvider: jest.fn().mockResolvedValue({
        created: 1,
        updated: 0,
        deleted: 0,
        errors: [],
      }),
    };
    const service = new SuggestionExecutorService(
      {} as never,
      externalTasks as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        resolveExecutionProvider: jest.fn().mockResolvedValue('LINEAR'),
      } as never,
    );

    const result = await (
      service as unknown as {
        execute(
          suggestion: ReturnType<typeof createSuggestion>,
          input: { suggestionId: string; userId: string; organizationId: string },
        ): Promise<Record<string, unknown>>;
      }
    ).execute(createSuggestion(), {
      suggestionId: 'sug_123',
      userId: 'user_123',
      organizationId: 'org_123',
    });

    expect(result).toEqual({
      success: true,
      externalTaskId: 'issue_789',
      externalTaskKey: 'ENG-789',
      externalTaskUrl: 'https://linear.app/issue/ENG-789',
    });
    expect(provider.createTask).toHaveBeenCalledTimes(1);
    expect(externalTasks.syncFromProvider).toHaveBeenCalledWith('org_123', 'LINEAR', {
      projectId: 'team_123',
      fullSync: false,
    });
  });
});
