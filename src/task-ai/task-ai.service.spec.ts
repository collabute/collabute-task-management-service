jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock-id',
  init: () => () => 'mock-id',
  getConstants: () => ({}),
  isCuid: () => true,
}));

import { TaskAiService } from './task-ai.service';
import type { AutonomyDecision } from '../common/clients/gateway-memory.client';
import type { PendingTaskAction } from './pending-action.types';
import type { TaskChatStreamEvent } from './task-ai.types';

const learningDecision: AutonomyDecision = {
  allowed: false,
  mode: 'ask_first',
  reason: 'Collabute is still learning.',
  reasons: ['Still learning from 2 suggestion outcomes across 1 active day.'],
  trust: {
    score: 54,
    level: 'learning',
    policy: 'ask_first',
    reasons: ['Still learning from 2 suggestion outcomes across 1 active day.'],
    outcomes: {
      accepted: 1,
      edited: 1,
      dismissed: 0,
      total: 2,
      windowDays: 30,
    },
    requirements: {
      minOutcomesRequired: 6,
      minActiveDaysRequired: 2,
    },
  },
};

const highTrustDecision: AutonomyDecision = {
  allowed: true,
  mode: 'auto_execute',
  reason: 'High trust and reversible low-risk action.',
  reasons: ['High trust allows reversible task actions to proceed.'],
  trust: {
    score: 84,
    level: 'high',
    policy: 'auto_execute_reversible',
    reasons: ['Most recent suggestions were accepted without edits.'],
    outcomes: {
      accepted: 8,
      edited: 0,
      dismissed: 0,
      total: 8,
      windowDays: 30,
    },
    requirements: {
      minOutcomesRequired: 6,
      minActiveDaysRequired: 2,
    },
  },
};

const userContext = {
  userId: 'user-1',
  organizationId: 'org-1',
  userEmail: 'person@example.com',
  role: 'member',
  permissions: [] as string[],
};

const pendingCreate: PendingTaskAction = {
  action: 'create',
  userId: userContext.userId,
  organizationId: userContext.organizationId,
  providerType: 'LINEAR',
  createdAt: '2026-05-16T12:00:00.000Z',
  payload: {
    title: 'Private title',
    description: 'Private description',
  },
};

describe('TaskAiService integration context helpers', () => {
  const service = Object.create(TaskAiService.prototype) as {
    createNotConnectedResponse: (
      type: string,
      providerType?: 'LINEAR' | 'JIRA',
    ) => Record<string, unknown>;
    buildProviderMentionGuidance: (mentions?: string[]) => string;
    createProgressStep: (
      id: string,
      key: string,
      label: string,
      status: 'started' | 'complete' | 'error',
      source: 'system' | 'context' | 'tool' | 'model',
      toolCallId?: string,
    ) => Record<string, unknown>;
    getToolProgressLabel: (toolName: string) => string;
    withAgentProgress: (
      events: AsyncIterable<TaskChatStreamEvent>,
      conversationId: string,
    ) => AsyncGenerator<TaskChatStreamEvent>;
    getActiveTaskProvider: (
      organizationId: string,
      preferredTaskProvider?: 'LINEAR' | 'JIRA',
    ) => Promise<{ provider: string | null; error?: string }>;
    taskDestination: {
      resolveExecutionProvider: (organizationId: string) => Promise<string>;
    };
    externalTasksService: {
      getConnection: (
        organizationId: string,
        providerType: string,
      ) => Promise<{ id: string } | null>;
    };
  };

  it('returns a Jira-specific connect prompt when the request surface is Jira', () => {
    expect(service.createNotConnectedResponse('task_preview', 'JIRA')).toMatchObject({
      type: 'connect_prompt',
      integrationType: 'jira',
      integrationName: 'Jira',
      toolName: 'task_preview',
      message: 'I can help with that, but Jira isn\'t connected yet. Connect it and I\'ll continue.',
    });
  });

  it('falls back to native Collabute when no external task provider is connected', async () => {
    service.externalTasksService = {
      getConnection: jest.fn().mockResolvedValue(null),
    };
    service.taskDestination = {
      resolveExecutionProvider: jest.fn().mockResolvedValue('COLLABUTE'),
    };

    await expect(service.getActiveTaskProvider('org-1')).resolves.toEqual({
      provider: 'COLLABUTE',
    });
    expect(service.taskDestination.resolveExecutionProvider).toHaveBeenCalledWith('org-1');
  });

  it('returns null when a preferred external provider is required but missing', async () => {
    service.externalTasksService = {
      getConnection: jest.fn().mockResolvedValue(null),
    };
    service.taskDestination = {
      resolveExecutionProvider: jest.fn(),
    };

    await expect(service.getActiveTaskProvider('org-1', 'LINEAR')).resolves.toEqual({
      provider: null,
      error: 'LINEAR is not connected',
    });
    expect(service.taskDestination.resolveExecutionProvider).not.toHaveBeenCalled();
  });

  it('turns provider mentions into prompt guidance instead of silently ignoring them', () => {
    expect(service.buildProviderMentionGuidance(['posthog', 'linear'])).toContain(
      'PostHog, Linear',
    );
  });

  it('emits the shared structured progress contract for task tools', () => {
    expect(
      service.createProgressStep(
        'tool-1',
        'searchTasks',
        service.getToolProgressLabel('searchTasks'),
        'started',
        'tool',
        'tool-1',
      ),
    ).toEqual({
      type: 'step',
      step: {
        id: 'tool-1',
        key: 'searchTasks',
        label: 'Searching tasks',
        status: 'started',
        source: 'tool',
        toolCallId: 'tool-1',
      },
    });
  });

  it('wraps provider tool events with ordered progress and completion', async () => {
    async function* providerEvents(): AsyncGenerator<TaskChatStreamEvent> {
      yield {
        type: 'tool_call',
        toolCall: {
          id: 'tool-1',
          name: 'searchTasks',
          arguments: {},
        },
      };
      yield {
        type: 'tool_result',
        toolResult: {
          id: 'tool-1',
          name: 'searchTasks',
          result: { tasks: [] },
        },
      };
      yield { type: 'chunk', content: 'Done' };
    }

    const events: TaskChatStreamEvent[] = [];
    for await (const event of service.withAgentProgress(providerEvents(), 'task-conv-1')) {
      events.push(event);
    }

    expect(
      events.map((event) =>
        event.type === 'step' ? `${event.step?.key}:${event.step?.status}` : event.type,
      ),
    ).toEqual([
      'generate_answer:started',
      'searchTasks:started',
      'tool_call',
      'searchTasks:complete',
      'tool_result',
      'chunk',
      'generate_answer:complete',
      'done',
    ]);
    expect(events.at(-1)).toEqual({ type: 'done', content: 'task-conv-1' });
  });
});

describe('TaskAiService trust autonomy helpers', () => {
  function createHarness(decision: AutonomyDecision) {
    const harness = Object.create(TaskAiService.prototype) as any;
    harness.gatewayMemory = {
      evaluateTrust: jest.fn().mockResolvedValue(decision),
      recordTrustOutcome: jest.fn().mockResolvedValue({ recorded: 1 }),
    };
    harness.redis = {
      isAvailable: jest.fn(() => true),
    };
    harness.executeConfirmAction = jest.fn().mockResolvedValue({
      type: 'task_executed',
      action: 'create',
    });
    return harness;
  }

  it('keeps low-trust prepared task actions behind confirmation', async () => {
    const harness = createHarness(learningDecision);
    const preview = {
      type: 'task_preview',
      action: 'create',
      pendingId: 'pending-1',
      requiresConfirmation: true,
    };

    await expect(
      harness.maybeAutoExecutePreparedTaskAction(userContext, 'pending-1', pendingCreate, preview),
    ).resolves.toMatchObject({
      ...preview,
      requiresConfirmation: true,
      trustLevel: 'learning',
      autonomyDecision: learningDecision,
    });
    expect(harness.executeConfirmAction).not.toHaveBeenCalled();
  });

  it('auto-executes high-trust reversible prepared task actions through confirm path', async () => {
    const harness = createHarness(highTrustDecision);

    await expect(
      harness.maybeAutoExecutePreparedTaskAction(userContext, 'pending-1', pendingCreate, {
        type: 'task_preview',
        pendingId: 'pending-1',
      }),
    ).resolves.toMatchObject({
      type: 'task_executed',
      action: 'create',
      requiresConfirmation: false,
      trustLevel: 'high',
    });
    expect(harness.executeConfirmAction).toHaveBeenCalledWith(userContext, {
      pendingId: 'pending-1',
      confirmed: true,
      modifications: {},
      autoExecuted: true,
      autonomyDecision: highTrustDecision,
    });
  });

  it('records edited outcomes with counts only', async () => {
    const harness = createHarness(highTrustDecision);

    await harness.recordTrustOutcomeForPending(
      userContext,
      pendingCreate,
      'edited',
      {
        title: 'Changed private title',
        description: 'Changed private description',
      },
      false,
    );

    expect(harness.gatewayMemory.recordTrustOutcome).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
      outcome: 'edited',
      actionKind: 'task.create',
      surface: 'task_ai',
      toolRisk: 'mutate_internal',
      provider: 'LINEAR',
      targetType: 'task',
      autoExecuted: false,
      metadata: {
        modificationCount: 2,
        isBulkAction: false,
        itemCount: 1,
      },
    });
  });

  function createConfirmHarness(
    pending: PendingTaskAction,
    options?: { count?: number; ttl?: number },
  ) {
    const harness = Object.create(TaskAiService.prototype) as any;
    harness.logger = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };
    harness.redis = {
      isAvailable: jest.fn(() => true),
      getJSON: jest.fn().mockResolvedValue(pending),
      del: jest.fn().mockResolvedValue(undefined),
      incr: jest.fn().mockResolvedValue(options?.count ?? 1),
      expire: jest.fn().mockResolvedValue(undefined),
      ttl: jest.fn().mockResolvedValue(options?.ttl ?? 30),
    };
    harness.gatewayMemory = {
      recordTrustOutcome: jest.fn().mockResolvedValue({ recorded: 1 }),
    };
    harness.externalTasksService = {
      createInProvider: jest.fn().mockResolvedValue({
        id: 'task-1',
        externalKey: 'COL-1',
        title: pending.action === 'create' ? pending.payload.title : 'Created task',
        externalUrl: 'https://linear.app/task/COL-1',
      }),
      bulkCreateInProvider: jest.fn().mockResolvedValue([]),
      updateInProvider: jest.fn().mockResolvedValue({
        id: 'task-1',
        externalKey: 'COL-1',
        title: 'Updated task',
        externalUrl: 'https://linear.app/task/COL-1',
      }),
    };
    return harness;
  }

  it('denies confirmed task writes when effective permissions cannot modify tasks', async () => {
    const harness = createConfirmHarness(pendingCreate);

    await expect(
      harness.executeConfirmAction(
        { ...userContext, permissions: ['task:view'], role: 'member' },
        { pendingId: 'pending-1', confirmed: true, modifications: {} },
      ),
    ).resolves.toMatchObject({
      type: 'task_executed',
      errorCode: 'TASK_PERMISSION_DENIED',
    });

    expect(harness.externalTasksService.createInProvider).not.toHaveBeenCalled();
    expect(harness.gatewayMemory.recordTrustOutcome).not.toHaveBeenCalled();
    expect(harness.redis.del).not.toHaveBeenCalled();
  });

  it('denies confirmed task writes when the tool rate limit is exhausted', async () => {
    const harness = createConfirmHarness(pendingCreate, { count: 16, ttl: 42 });

    await expect(
      harness.executeConfirmAction(
        { ...userContext, permissions: ['task:create'], role: 'member' },
        { pendingId: 'pending-1', confirmed: true, modifications: {} },
      ),
    ).resolves.toMatchObject({
      type: 'task_executed',
      errorCode: 'TASK_RATE_LIMITED',
      details: { retryAfterMs: 42_000 },
    });

    expect(harness.externalTasksService.createInProvider).not.toHaveBeenCalled();
    expect(harness.gatewayMemory.recordTrustOutcome).not.toHaveBeenCalled();
    expect(harness.redis.del).not.toHaveBeenCalled();
  });

  it('classifies unchanged full-field confirmations as accepted', async () => {
    const harness = createConfirmHarness(pendingCreate);

    await harness.executeConfirmAction(
      { ...userContext, permissions: ['task:create'], role: 'member' },
      {
        pendingId: 'pending-1',
        confirmed: true,
        modifications: {
          title: 'Private title',
          description: 'Private description',
          priority: undefined,
          dueDate: undefined,
          projectId: undefined,
        },
      },
    );

    expect(harness.gatewayMemory.recordTrustOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'accepted',
        metadata: expect.objectContaining({ modificationCount: 0 }),
      }),
    );
  });

  it('classifies changed confirmed fields as edited', async () => {
    const harness = createConfirmHarness(pendingCreate);

    await harness.executeConfirmAction(
      { ...userContext, permissions: ['task:create'], role: 'member' },
      {
        pendingId: 'pending-1',
        confirmed: true,
        modifications: {
          title: 'Changed title',
          description: 'Private description',
        },
      },
    );

    expect(harness.gatewayMemory.recordTrustOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'edited',
        metadata: expect.objectContaining({ modificationCount: 1 }),
      }),
    );
  });
});

describe('TaskAiService task-detail mutations', () => {
  type TaskDetailMutationHarness = {
    externalTasksService: {
      getConnection: jest.Mock;
      getTask: jest.Mock;
      getTaskByIdentifier: jest.Mock;
      listTasks: jest.Mock;
    };
    redis: {
      isAvailable: jest.Mock;
      setJSON: jest.Mock;
    };
    gatewayMemory: {
      evaluateTrust: jest.Mock;
    };
    executePrepareUpdateTask: (
      context: typeof userContext,
      args: Record<string, unknown>,
      preferredTaskProvider?: 'LINEAR' | 'JIRA',
      currentTaskId?: string,
    ) => Promise<Record<string, unknown>>;
  };

  function createTaskDetailMutationHarness() {
    const currentTask = {
      id: 'task-current',
      externalKey: 'COL-547',
      providerType: 'LINEAR',
      title: 'Original title',
      description: 'Original description',
      status: 'IN_PROGRESS',
      priority: 'MEDIUM',
      dueDate: null,
      assigneeName: 'Ada',
    };
    const harness = Object.create(TaskAiService.prototype) as unknown as TaskDetailMutationHarness;
    harness.externalTasksService = {
      getConnection: jest.fn(async (_organizationId: string, providerType: string) =>
        providerType === 'LINEAR' ? { id: 'linear-connection' } : null,
      ),
      getTask: jest.fn(async (taskId: string) => (taskId === currentTask.id ? currentTask : null)),
      getTaskByIdentifier: jest.fn().mockResolvedValue(currentTask),
      listTasks: jest.fn().mockResolvedValue({
        tasks: Array.from({ length: 50 }, (_, index) => ({
          ...currentTask,
          id: `recent-task-${index}`,
          externalKey: `COL-${index}`,
        })),
        total: 1_319,
      }),
    };
    harness.redis = {
      isAvailable: jest.fn(() => true),
      setJSON: jest.fn().mockResolvedValue(undefined),
    };
    harness.gatewayMemory = {
      evaluateTrust: jest.fn().mockResolvedValue(learningDecision),
    };
    return { harness, currentTask };
  }

  it('prepares an update for the open task even when it is outside the recent-task window', async () => {
    const { harness, currentTask } = createTaskDetailMutationHarness();

    await expect(
      harness.executePrepareUpdateTask(
        userContext,
        {
          taskIdentifier: currentTask.externalKey,
          description: 'Clearer description',
        },
        'LINEAR',
        currentTask.id,
      ),
    ).resolves.toMatchObject({
      type: 'task_preview',
      action: 'update',
      taskIdentifier: 'COL-547',
      proposedChanges: {
        description: 'Clearer description',
      },
      requiresConfirmation: true,
    });
  });

  it('targets the active provider row when the open task came from a stale connection', async () => {
    const { harness, currentTask } = createTaskDetailMutationHarness();
    const staleTask = {
      ...currentTask,
      id: 'stale-task-row',
      connectionId: 'stale-linear-connection',
    };
    const activeTask = {
      ...currentTask,
      id: 'active-task-row',
      connectionId: 'linear-connection',
    };
    harness.externalTasksService.getTask.mockImplementation(async (taskId: string) => {
      if (taskId === staleTask.id) return staleTask;
      if (taskId === activeTask.id) return activeTask;
      return null;
    });
    harness.externalTasksService.getTaskByIdentifier = jest.fn().mockResolvedValue(activeTask);

    await harness.executePrepareUpdateTask(
      userContext,
      {
        taskIdentifier: staleTask.externalKey,
        description: 'Clearer description',
      },
      'LINEAR',
      staleTask.id,
    );

    expect(harness.redis.setJSON).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        providerType: 'LINEAR',
        payload: expect.objectContaining({
          taskId: activeTask.id,
          taskKey: 'COL-547',
        }),
      }),
      expect.any(Number),
    );
  });

  it('keeps a Linear task mutation on Linear when Jira is also connected', async () => {
    const { harness, currentTask } = createTaskDetailMutationHarness();
    harness.externalTasksService.getConnection.mockImplementation(
      async (_organizationId: string, providerType: string) => ({
        id: `${providerType.toLowerCase()}-connection`,
        providerType,
      }),
    );

    await harness.executePrepareUpdateTask(
      userContext,
      {
        taskIdentifier: currentTask.externalKey,
        description: 'Clearer description',
      },
      'LINEAR',
      currentTask.id,
    );

    expect(harness.redis.setJSON).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        providerType: 'LINEAR',
      }),
      expect.any(Number),
    );
  });

  it('does not misreport a resolver outage as a missing task', async () => {
    const { harness, currentTask } = createTaskDetailMutationHarness();
    harness.externalTasksService.getTaskByIdentifier.mockRejectedValue(
      new Error('task lookup database unavailable'),
    );

    await expect(
      harness.executePrepareUpdateTask(
        userContext,
        {
          taskIdentifier: currentTask.externalKey,
          description: 'Clearer description',
        },
        'LINEAR',
        currentTask.id,
      ),
    ).rejects.toThrow('task lookup database unavailable');
  });
});

describe('TaskAiService.prepareImplementTask', () => {
  type ImplementHarness = {
    logger: { error: jest.Mock };
    getActiveTaskProvider: jest.Mock;
    resolveTaskId: (typeof TaskAiService.prototype)['resolveTaskId'];
    externalTasksService: {
      getTask: jest.Mock;
      createInProvider: jest.Mock;
    };
    executePrepareImplementTask: (
      context: typeof userContext,
      args: Record<string, unknown>,
      preferredTaskProvider?: 'LINEAR' | 'JIRA',
      currentTaskId?: string,
    ) => Promise<Record<string, unknown>>;
  };

  function createImplementHarness() {
    const currentTask = {
      id: 'task-current',
      externalKey: 'COL-547',
      title: 'Open task',
    };
    const harness = Object.create(TaskAiService.prototype) as unknown as ImplementHarness;
    harness.logger = { error: jest.fn() };
    harness.getActiveTaskProvider = jest.fn().mockResolvedValue({ provider: 'COLLABUTE' });
    harness.resolveTaskId = TaskAiService.prototype['resolveTaskId'];
    harness.externalTasksService = {
      getTask: jest.fn(async (taskId: string) =>
        taskId === currentTask.id ? currentTask : null,
      ),
      createInProvider: jest.fn().mockResolvedValue({
        id: 'task-created',
        externalKey: 'COL-12',
      }),
    };
    return { harness, currentTask };
  }

  it('returns a preview for the open task when no extra key is given', async () => {
    const { harness, currentTask } = createImplementHarness();
    harness.resolveTaskId = jest
      .fn()
      .mockResolvedValue({ taskId: currentTask.id, taskKey: currentTask.externalKey });

    await expect(
      harness.executePrepareImplementTask(userContext, {}, undefined, currentTask.id),
    ).resolves.toEqual(
      expect.objectContaining({
        type: 'implementation_preview',
        taskId: currentTask.id,
        taskKey: currentTask.externalKey,
        title: currentTask.title,
        requiresConfirmation: true,
      }),
    );
    expect(harness.externalTasksService.createInProvider).not.toHaveBeenCalled();
  });

  it('creates a task when the list chat has no identifier', async () => {
    const { harness } = createImplementHarness();

    await expect(
      harness.executePrepareImplementTask(userContext, {
        title: 'Add typecheck',
        prompt: 'Add a typecheck command',
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        type: 'implementation_preview',
        taskId: 'task-created',
        taskKey: 'COL-12',
        title: 'Add typecheck',
      }),
    );
    expect(harness.externalTasksService.createInProvider).toHaveBeenCalledWith(
      userContext.organizationId,
      'COLLABUTE',
      expect.objectContaining({ title: 'Add typecheck' }),
    );
  });

  it.each(['cursor', 'tembo', 'devin'] as const)(
    'keeps the %s provider the user asked for',
    async (provider) => {
      const { harness, currentTask } = createImplementHarness();
      harness.resolveTaskId = jest
        .fn()
        .mockResolvedValue({ taskId: currentTask.id, taskKey: currentTask.externalKey });

      await expect(
        harness.executePrepareImplementTask(userContext, { provider }, undefined, currentTask.id),
      ).resolves.toEqual(expect.objectContaining({ suggestedProvider: provider }));
    },
  );

  it('drops an unknown provider instead of guessing one', async () => {
    const { harness, currentTask } = createImplementHarness();
    harness.resolveTaskId = jest
      .fn()
      .mockResolvedValue({ taskId: currentTask.id, taskKey: currentTask.externalKey });

    const result = await harness.executePrepareImplementTask(
      userContext,
      { provider: 'copilot' },
      undefined,
      currentTask.id,
    );
    expect(result).toEqual(expect.objectContaining({ taskId: currentTask.id }));
    expect(result.suggestedProvider).toBeUndefined();
  });

  it('errors when title and prompt are empty', async () => {
    const { harness } = createImplementHarness();

    await expect(harness.executePrepareImplementTask(userContext, {})).resolves.toEqual({
      type: 'implementation_preview',
      error: 'Describe the work to implement.',
      requiresConfirmation: true,
    });
  });
});
