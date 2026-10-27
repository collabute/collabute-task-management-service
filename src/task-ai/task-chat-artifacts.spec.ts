jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock-id',
  init: () => () => 'mock-id',
  getConstants: () => ({}),
  isCuid: () => true,
}));

import { ChatArtifactsClient } from '../common/clients/chat-artifacts.client';
import { SideEventChannel, mergeSideEvents } from './side-event-channel';
import { TaskAiService } from './task-ai.service';
import type { ToolDefinition } from '../ai';

const userContext = {
  userId: 'user-1',
  organizationId: 'org-1',
  userEmail: 'person@example.com',
};

const summary = {
  artifactId: 'art_abc',
  kind: 'pdf' as const,
  title: 'Launch plan',
  version: 1,
  mimeType: 'application/pdf',
  sizeBytes: 10,
  status: 'ready' as const,
  hasFile: true,
};

describe('mergeSideEvents', () => {
  it('yields side events as they happen, before the next main event', async () => {
    const side = new SideEventChannel<string>();
    let release!: () => void;
    const toolDone = new Promise<void>((resolve) => {
      release = resolve;
    });
    async function* main() {
      yield 'tool_call';
      await toolDone;
      yield 'tool_result';
    }

    const seen: string[] = [];
    for await (const event of mergeSideEvents(main(), side)) {
      seen.push(event);
      if (event === 'tool_call') {
        side.push('progress-1');
        setTimeout(() => {
          side.push('progress-2');
          release();
        }, 5);
      }
    }

    expect(seen).toEqual(['tool_call', 'progress-1', 'progress-2', 'tool_result']);
  });
});

describe('TaskAiService createArtifact', () => {
  function makeService(available: boolean) {
    const service = Object.create(TaskAiService.prototype) as {
      chatArtifacts: { isAvailable: jest.Mock; generate: jest.Mock; list: jest.Mock };
      loadMessageRows: jest.Mock;
      buildArtifactTools: (...args: unknown[]) => Record<string, ToolDefinition>;
      getMessages: TaskAiService['getMessages'];
    };
    service.chatArtifacts = {
      isAvailable: jest.fn().mockReturnValue(available),
      generate: jest.fn().mockResolvedValue(summary),
      list: jest.fn().mockResolvedValue([]),
    };
    return service;
  }

  it('is not offered when meeting-service is not configured', () => {
    const service = makeService(false);
    const tools = service.buildArtifactTools(userContext, {
      artifacts: { conversationId: 'task:t1', userMessage: 'hi', emit: jest.fn() },
    });
    expect(tools).toEqual({});
  });

  it('generates through meeting-service with the tool call id and the task conversation', async () => {
    const service = makeService(true);
    const emit = jest.fn();
    const tools = service.buildArtifactTools(userContext, {
      artifacts: { conversationId: 'task:t1', userMessage: 'make a PDF', emit },
    });

    const result = await tools.createArtifact.execute(
      { kind: 'pdf', title: 'Launch plan', brief: 'All the facts' },
      { toolCallId: 'call-1' },
    );

    expect(result).toEqual(summary);
    expect(service.chatArtifacts.generate).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        organizationId: 'org-1',
        conversationId: 'task:t1',
        toolCallId: 'call-1',
        kind: 'pdf',
        userMessage: 'make a PDF',
        surface: 'task-chat',
      }),
      emit,
      undefined,
    );
  });

  it('attaches each file to the first assistant reply after it was made', async () => {
    const service = makeService(true);
    service.loadMessageRows = jest.fn().mockResolvedValue([
      { role: 'user', content: 'make a PDF', createdAt: new Date('2026-10-27T10:00:00Z') },
      { role: 'assistant', content: 'Here it is.', createdAt: new Date('2026-10-27T10:01:00Z') },
      { role: 'user', content: 'thanks', createdAt: new Date('2026-10-27T10:02:00Z') },
      { role: 'assistant', content: 'Anytime.', createdAt: new Date('2026-10-27T10:03:00Z') },
    ]);
    service.chatArtifacts.list.mockResolvedValue([
      { ...summary, createdAt: '2026-10-27T10:00:50.000Z' },
    ]);

    const messages = await service.getMessages('t1', 'user-1', 'org-1');

    expect(service.chatArtifacts.list).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
      conversationId: 'task:t1',
      scope: 'history',
    });
    expect(messages[1].artifacts).toEqual([
      {
        type: 'generated_artifact',
        artifactId: 'art_abc',
        kind: 'pdf',
        title: 'Launch plan',
        version: 1,
        mimeType: 'application/pdf',
      },
    ]);
    expect(messages[3]).not.toHaveProperty('artifacts');
  });
});

describe('ChatArtifactsClient.generate', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  function makeClient() {
    const config = {
      get: (key: string) =>
        ({ MEETING_SERVICE_URL: 'http://meeting', INTERNAL_SERVICE_KEY: 'k'.repeat(40) })[key],
    };
    return new ChatArtifactsClient(config as never);
  }

  it('relays progress lines and returns the result, even when lines split across chunks', async () => {
    const progress = {
      type: 'artifact',
      artifact: {
        toolCallId: 'call-1',
        kind: 'pdf',
        title: 'Plan',
        version: 1,
        status: 'generating',
      },
    };
    const body = `${JSON.stringify(progress)}\n${JSON.stringify({ type: 'result', artifact: summary })}\n`;
    const encoder = new TextEncoder();
    const chunks = [body.slice(0, 30), body.slice(30)].map((part) => encoder.encode(part));
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      body: (async function* () {
        yield* chunks;
      })(),
    }) as never;
    const onProgress = jest.fn();

    const result = await makeClient().generate(
      {
        userId: 'user-1',
        organizationId: 'org-1',
        conversationId: 'task:t1',
        toolCallId: 'call-1',
        kind: 'pdf',
        title: 'Plan',
        brief: 'Facts',
        surface: 'task-chat',
      },
      onProgress,
    );

    expect(onProgress).toHaveBeenCalledWith(progress.artifact);
    expect(result).toEqual(summary);
    expect(global.fetch).toHaveBeenCalledWith(
      'http://meeting/internal/chat-artifacts/generate',
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-internal-service-key': 'k'.repeat(40) }),
      }),
    );
  });

  it('returns an error the model can relay when meeting-service fails', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500, body: null }) as never;
    const result = await makeClient().generate(
      {
        userId: 'user-1',
        organizationId: 'org-1',
        conversationId: 'task:t1',
        toolCallId: 'call-1',
        kind: 'pdf',
        title: 'Plan',
        brief: 'Facts',
        surface: 'task-chat',
      },
      jest.fn(),
    );
    expect(result).toEqual({ error: 'The file could not be created.' });
  });
});
