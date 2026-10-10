import { ConfigService } from '@nestjs/config';
import { generateText, streamText } from 'ai';
import { VercelAiService, type StreamEvent } from './vercel-ai.service';

jest.mock('ai', () => ({
  generateText: jest.fn(),
  streamText: jest.fn(),
  isStepCount: jest.fn(() => ({ type: 'step-count' })),
  Output: { object: jest.fn() },
}));

jest.mock('@ai-sdk/openai', () => ({
  createOpenAI: jest.fn(() => ({
    chat: jest.fn(() => ({ modelId: 'anthropic/claude-haiku-5.5' })),
  })),
}));

jest.mock('@posthog/ai', () => ({
  withTracing: (model: unknown) => model,
}));

jest.mock('posthog-node', () => ({
  PostHog: jest.fn(),
}));

const mockedGenerateText = jest.mocked(generateText);
const mockedStreamText = jest.mocked(streamText);

async function* streamParts(parts: unknown[]): AsyncGenerator<unknown> {
  for (const part of parts) yield part;
}

describe('VercelAiService tool completion contract', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns and persists a final answer after a tool-only completion', async () => {
    mockedStreamText.mockReturnValue({
      consumeStream: jest.fn(),
      stream: streamParts([
        {
          type: 'tool-result',
          toolCallId: 'tool-1',
          toolName: 'searchTasks',
          output: {
            tasks: [
              {
                externalKey: 'COL-419',
                title: 'Plan HIPAA compliance implementation',
                priority: 'HIGH',
                status: 'BACKLOG',
              },
            ],
          },
        },
        { type: 'finish', finishReason: 'tool-calls' },
      ]),
    } as never);
    mockedGenerateText.mockResolvedValue({
      text: 'Start with COL-419 because it carries compliance risk.',
    } as never);
    const onEnd = jest.fn();
    const service = new VercelAiService({
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'OPENROUTER_API_KEY') return 'test-ai-key';
        if (key === 'POSTHOG_PROJECT_API_KEY') return '';
        return fallback;
      }),
    } as unknown as ConfigService);

    const events: StreamEvent[] = [];
    for await (const event of service.streamChatWithTools({
      model: 'anthropic/claude-haiku-5.5',
      messages: [{ role: 'user', content: 'Prioritize the ownerless backlog.' }],
      tools: {
        searchTasks: {
          description: 'Search tasks',
          inputSchema: {} as never,
          execute: jest.fn(),
        },
      },
      maxSteps: 3,
      onEnd,
    })) {
      events.push(event);
    }

    expect(events).toContainEqual({
      type: 'chunk',
      content: 'Start with COL-419 because it carries compliance risk.',
    });
    expect(onEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Start with COL-419 because it carries compliance risk.',
        finishReason: 'tool-completion-recovery',
      }),
    );
  });
});
