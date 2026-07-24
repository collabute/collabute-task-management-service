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
  };

  it('returns a Jira-specific connect prompt when the request surface is Jira', () => {
    expect(service.createNotConnectedResponse('task_preview', 'JIRA')).toMatchObject({
      type: 'connect_prompt',
      integrationType: 'jira',
      integrationName: 'Jira',
      toolName: 'task_preview',
      message: 'Connect Jira to continue.',
    });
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
