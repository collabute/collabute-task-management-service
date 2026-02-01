import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { generateText, createGateway } from 'ai';

export interface ChatCompletionRequest {
  model: string;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  temperature?: number;
  maxOutputTokens?: number;
}

@Injectable()
export class VercelAiService {
  private readonly logger = new Logger(VercelAiService.name);
  private readonly apiKey: string;
  private readonly gateway: ReturnType<typeof createGateway> | null;

  constructor(private readonly configService: ConfigService) {
    this.apiKey = this.configService.get<string>('AI_GATEWAY_API_KEY', '');

    if (!this.apiKey) {
      this.logger.warn(
        'AI_GATEWAY_API_KEY not configured - AI features disabled',
      );
      this.gateway = null;
    } else {
      this.gateway = createGateway({
        apiKey: this.apiKey,
      });
    }
  }

  isAvailable(): boolean {
    return this.gateway !== null;
  }

  /**
   * Generate complete text response using AI SDK generateText
   * Model format: "provider/model" (e.g., "fireworks/kimi-k2.5")
   */
  async generateChatText(request: ChatCompletionRequest): Promise<string> {
    if (!this.gateway) {
      throw new Error('AI Gateway not configured');
    }

    this.logger.debug(`Generating chat response: model=${request.model}`);

    const model = this.gateway.languageModel(request.model);

    const { text } = await generateText({
      model,
      messages: request.messages,
      temperature: request.temperature ?? 0.7,
    });

    return text;
  }

  /**
   * Generate structured JSON response
   */
  async generateJson<T>(
    request: ChatCompletionRequest,
    parseResult: (text: string) => T,
  ): Promise<T> {
    const text = await this.generateChatText({
      ...request,
      temperature: request.temperature ?? 0.3, // Lower temp for structured output
    });

    // Extract JSON from response (handle markdown code blocks)
    const jsonMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/) || [
      null,
      text,
    ];
    const jsonStr = jsonMatch[1]?.trim() || text.trim();

    return parseResult(jsonStr);
  }
}
