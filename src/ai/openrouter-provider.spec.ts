import {
  createOpenRouterFetch,
  createOpenRouterProvider,
  OPENROUTER_CHAT_MODEL,
} from './openrouter-provider';
import { VercelAiService } from './vercel-ai.service';

describe('OpenRouter provider', () => {
  it('uses the required provider identity and text model', () => {
    const provider = createOpenRouterProvider('test-openrouter-key');
    const model = provider.chat(OPENROUTER_CHAT_MODEL);

    expect(model.provider).toBe('openrouter.chat');
    expect(model.modelId).toBe('anthropic/claude-haiku-5.5');
  });

  it('enforces the pinned chat model when a caller requests a stale model', () => {
    const config = {
      get: jest.fn((key: string, fallback?: string) =>
        key === 'OPENROUTER_API_KEY' ? 'test-openrouter-key' : fallback,
      ),
    };
    const service = new VercelAiService(config as never);

    const model = service.getLanguageModel('anthropic/legacy-model') as { modelId: string };

    expect(model.modelId).toBe('anthropic/claude-haiku-5.5');
  });

  it('tries the priority tier first and keeps provider fallbacks', async () => {
    const calls: string[] = [];
    const baseFetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(typeof init?.body === 'string' ? init.body : '');
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    await createOpenRouterFetch(baseFetch)('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: OPENROUTER_CHAT_MODEL, messages: [] }),
    });

    expect(JSON.parse(calls[0])).toMatchObject({
      model: 'anthropic/claude-haiku-5.5',
      service_tier: 'priority',
      provider: { allow_fallbacks: true },
      models: [OPENROUTER_CHAT_MODEL, 'openai/gpt-6-luna'],
    });
  });

  it('strips sampling parameters Claude Haiku 5.5 rejects', async () => {
    const calls: string[] = [];
    const baseFetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(typeof init?.body === 'string' ? init.body : '');
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    await createOpenRouterFetch(baseFetch)('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: OPENROUTER_CHAT_MODEL,
        messages: [],
        temperature: 0.2,
        top_p: 0.9,
        top_k: 40,
        max_tokens: 500,
      }),
    });

    const body = JSON.parse(calls[0]);
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body).not.toHaveProperty('top_k');
    expect(body.max_tokens).toBe(500);
  });

  it('asks the chat model for high-effort reasoning unless the caller overrides it', async () => {
    const calls: string[] = [];
    const baseFetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(typeof init?.body === 'string' ? init.body : '');
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const routedFetch = createOpenRouterFetch(baseFetch);

    await routedFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: OPENROUTER_CHAT_MODEL, messages: [] }),
    });
    await routedFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: OPENROUTER_CHAT_MODEL,
        messages: [],
        reasoning: { effort: 'low' },
      }),
    });

    expect(JSON.parse(calls[0]).reasoning).toEqual({ effort: 'high' });
    expect(JSON.parse(calls[1]).reasoning).toEqual({ effort: 'low' });
  });
});
