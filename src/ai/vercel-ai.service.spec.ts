import { ConfigService } from '@nestjs/config';
import { createGateway, generateText, streamText } from 'ai';
import { VercelAiService, type StreamEvent } from './vercel-ai.service';

jest.mock('ai', () => ({
  createGateway: jest.fn(),
  generateText: jest.fn(),
  streamText: jest.fn(),
  stepCountIs: jest.fn(() => ({ type: 'step-count' })),
  Output: { object: jest.fn() },
}));

jest.mock('@posthog/ai', () => ({
  withTracing: (model: unknown) => model,
}));

jest.mock('posthog-node', () => ({
  PostHog: jest.fn(),
}));

const mockedCreateGateway = jest.mocked(createGateway);
const mockedGenerateText = jest.mocked(generateText);
const mockedStreamText = jest.mocked(streamText);

async function* streamParts(parts: unknown[]): AsyncGenerator<unknown> {
  for (const part of parts) yield part;
}

describe('VercelAiService tool completion contract', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedCreateGateway.mockReturnValue({
      languageModel: jest.fn().mockReturnValue({ modelId: 'test-model' }),
    } as never);
  });

  it('returns and persists a final answer after a tool-only completion', async () => {
    mockedStreamText.mockReturnValue({
      consumeStream: jest.fn(),
      fullStream: streamParts([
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
    const onFinish = jest.fn();
    const service = new VercelAiService({
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'AI_GATEWAY_API_KEY') return 'test-ai-key';
        if (key === 'POSTHOG_PROJECT_API_KEY') return '';
        return fallback;
      }),
    } as unknown as ConfigService);

    const events: StreamEvent[] = [];
    for await (const event of service.streamChatWithTools({
      model: 'gateway/test-model',
      messages: [{ role: 'user', content: 'Prioritize the ownerless backlog.' }],
      tools: {
        searchTasks: {
          description: 'Search tasks',
          inputSchema: {} as never,
          execute: jest.fn(),
        },
      },
      maxSteps: 3,
      onFinish,
    })) {
      events.push(event);
    }

    expect(events).toContainEqual({
      type: 'chunk',
      content: 'Start with COL-419 because it carries compliance risk.',
    });
    expect(onFinish).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Start with COL-419 because it carries compliance risk.',
        finishReason: 'tool-completion-recovery',
      }),
    );
  });
});
