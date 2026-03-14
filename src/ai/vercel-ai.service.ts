import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { generateText, createGateway, Output } from 'ai';
import { withTracing } from '@posthog/ai';
import { PostHog } from 'posthog-node';
import type { ZodSchema } from 'zod';

export interface ChatCompletionRequest {
  model: string;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  temperature?: number;
  maxOutputTokens?: number;
  analytics?: LlmAnalyticsContext;
}

export interface LlmAnalyticsContext {
  distinctId?: string;
  traceId?: string;
  properties?: Record<string, unknown>;
  groups?: Record<string, string>;
  privacyMode?: boolean;
}

@Injectable()
export class VercelAiService implements OnModuleDestroy {
  private readonly logger = new Logger(VercelAiService.name);
  private readonly apiKey: string;
  private readonly gateway: ReturnType<typeof createGateway> | null;
  private readonly posthogClient: PostHog | null;

  constructor(private readonly configService: ConfigService) {
    this.apiKey = this.configService.get<string>('AI_GATEWAY_API_KEY', '');
    const posthogApiKey = this.configService.get<string>(
      'POSTHOG_PROJECT_API_KEY',
      '',
    );
    const posthogHost = this.configService.get<string>(
      'POSTHOG_HOST',
      'https://us.i.posthog.com',
    );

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

    if (!posthogApiKey) {
      this.posthogClient = null;
      this.logger.warn(
        'POSTHOG_PROJECT_API_KEY not configured - LLM analytics disabled',
      );
    } else {
      this.posthogClient = new PostHog(posthogApiKey, {
        host: posthogHost,
      });
      this.logger.log('PostHog LLM analytics enabled');
    }
  }

  private withPosthogTracing<TModel>(
    model: TModel,
    analytics?: LlmAnalyticsContext,
  ): TModel {
    if (!this.posthogClient) return model;
    this.identifyForTracing(analytics);
    return withTracing(model as Parameters<typeof withTracing>[0], this.posthogClient, {
      posthogDistinctId: analytics?.distinctId,
      posthogTraceId: analytics?.traceId,
      posthogProperties: analytics?.properties,
      posthogGroups: analytics?.groups,
      posthogPrivacyMode: analytics?.privacyMode ?? true,
    }) as unknown as TModel;
  }

  getLanguageModel(
    modelId: string,
    analytics?: LlmAnalyticsContext,
  ): ReturnType<ReturnType<typeof createGateway>['languageModel']> {
    if (!this.gateway) {
      throw new Error('AI Gateway not configured');
    }
    return this.withPosthogTracing(
      this.gateway.languageModel(modelId),
      analytics,
    );
  }

  isAvailable(): boolean {
    return this.gateway !== null;
  }

  getGateway(): ReturnType<typeof createGateway> | null {
    return this.gateway;
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.posthogClient) return;
    await this.posthogClient.shutdown();
  }

  private extractUserEmail(analytics?: LlmAnalyticsContext): string | undefined {
    const properties = analytics?.properties;
    const candidate =
      (typeof properties?.userEmail === 'string' && properties.userEmail) ||
      (typeof properties?.email === 'string' && properties.email) ||
      undefined;
    if (!candidate) return undefined;
    const email = candidate.trim().toLowerCase();
    if (!email || email === 'unknown@example.com') return undefined;
    return email;
  }

  private identifyForTracing(analytics?: LlmAnalyticsContext): void {
    if (!this.posthogClient || !analytics?.distinctId) return;
    const email = this.extractUserEmail(analytics);
    if (!email) return;
    this.posthogClient.identify({
      distinctId: analytics.distinctId,
      properties: {
        email,
        userEmail: email,
      },
    });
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

    const model = this.getLanguageModel(request.model, request.analytics);

    const { text } = await generateText({
      model,
      messages: request.messages,
      temperature: request.temperature ?? 0.7,
    });

    return text;
  }

  /**
   * Generate structured output using Zod schema (modern AI SDK pattern)
   * Uses generateText with Output.object() instead of manual JSON parsing
   */
  async generateStructuredOutput<T>(
    request: ChatCompletionRequest & { schema: ZodSchema<T> },
  ): Promise<T> {
    if (!this.gateway) {
      throw new Error('AI Gateway not configured');
    }

    this.logger.debug(`Generating structured output: model=${request.model}`);

    const model = this.getLanguageModel(request.model, request.analytics);

    const { output } = await generateText({
      model,
      messages: request.messages,
      output: Output.object({ schema: request.schema }),
      temperature: request.temperature ?? 0.3,
    });

    if (output === undefined) {
      throw new Error('AI model did not return structured output');
    }

    return output;
  }
}
