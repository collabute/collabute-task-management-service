import { BadRequestException } from '@nestjs/common';
import { ZodValidationPipe } from '../common';
import { TaskChatBodySchema, TaskListChatRequestSchema } from './task-ai.types';

describe('Task AI request validation', () => {
  it('accepts the desktop memory-first retrieval contract for task-list chat', () => {
    const result = TaskListChatRequestSchema.safeParse({
      message: 'What should I tackle next?',
      providerType: 'linear',
      retrieval: {
        mode: 'memory_first',
        contextScope: 'task-list',
        query: 'What should I tackle next?',
        thresholds: {
          minScoreToAnswer: 0.62,
          minItemsToSkipFallback: 3,
        },
        limits: {
          memoryTopK: 12,
          fallbackTopK: 8,
        },
      },
    });

    expect(result.success).toBe(true);
    if (!result.success) {
      throw result.error;
    }

    expect(result.data.providerType).toBe('LINEAR');
    expect(result.data.retrieval?.mode).toBe('memory_first');
  });

  it('preserves mentioned integrations in provider context', () => {
    const result = TaskListChatRequestSchema.safeParse({
      message: 'Check PostHog and Linear work',
      providerType: 'linear',
      providerContext: {
        mentionedIntegrations: ['posthog', 'linear'],
        posthog: { projectId: '305636' },
      },
      retrieval: {
        mode: 'memory_first',
        contextScope: 'task-list',
        query: 'Check PostHog and Linear work',
        thresholds: {
          minScoreToAnswer: 0.62,
          minItemsToSkipFallback: 3,
        },
        limits: {
          memoryTopK: 12,
          fallbackTopK: 8,
        },
      },
    });

    expect(result.success).toBe(true);
    if (!result.success) {
      throw result.error;
    }

    expect(result.data.providerContext?.mentionedIntegrations).toEqual(['posthog', 'linear']);
    expect(result.data.providerContext?.posthog?.projectId).toBe('305636');
  });

  it('requires a taskId for task-scoped memory-first retrieval', () => {
    const result = TaskChatBodySchema.safeParse({
      message: 'Draft an update',
      providerType: 'LINEAR',
      retrieval: {
        mode: 'memory_first',
        contextScope: 'task',
        query: 'Draft an update',
        thresholds: {
          minScoreToAnswer: 0.62,
          minItemsToSkipFallback: 3,
        },
        limits: {
          memoryTopK: 12,
          fallbackTopK: 8,
        },
      },
    });

    expect(result.success).toBe(false);
  });

  it('throws BadRequestException instead of ZodError for invalid task-list payloads', () => {
    const pipe = new ZodValidationPipe(TaskListChatRequestSchema);

    expect(() =>
      pipe.transform({
        message: 'Hello',
        providerType: 'LINEAR',
        retrieval: {
          mode: 'sometimes',
        },
      }),
    ).toThrow(BadRequestException);
  });
});
