import type { ConfigService } from '@nestjs/config';
import {
  createOpenRouterProvider,
  OPENROUTER_CHAT_MODEL,
} from './openrouter-provider';
import { OpenRouterService } from './openrouter.service';

describe('OpenRouter provider', () => {
  it('uses the required provider identity and text model', () => {
    const provider = createOpenRouterProvider('test-openrouter-key');
    const model = provider.chat(OPENROUTER_CHAT_MODEL);

    expect(model.provider).toBe('openrouter.chat');
    expect(model.modelId).toBe('openai/gpt-5.6-terra');
  });

  it('enforces Terra when a caller requests a stale model', () => {
    const config = {
      get: jest.fn((key: string, fallback?: string) =>
        key === 'OPENROUTER_API_KEY' ? 'test-openrouter-key' : fallback,
      ),
    } as unknown as ConfigService;
    const service = new OpenRouterService(config);

    const model = service.getLanguageModel('anthropic/legacy-model');

    expect(model.modelId).toBe('openai/gpt-5.6-terra');
  });
});
