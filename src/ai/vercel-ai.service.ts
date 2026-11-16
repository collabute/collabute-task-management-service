import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { generateText, streamText, Output, isStepCount, type ModelMessage } from 'ai';
import { withTracing } from '@posthog/ai';
import { PostHog } from 'posthog-node';
import type { ZodSchema } from 'zod';
import { createOpenRouterProvider, OPENROUTER_CHAT_MODEL } from './openrouter-provider';
import {
  buildDeterministicToolCompletion,
  serializeToolCompletionContext,
  type ToolCompletionRecord,
} from './tool-completion';

export interface ChatCompletionRequest {
  model: string;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  instructions?: string;
  temperature?: number;
  maxOutputTokens?: number;
  analytics?: LlmAnalyticsContext;
}

export interface ToolExecuteOptions {
  toolCallId: string;
  abortSignal?: AbortSignal;
}

export interface ToolDefinition {
  description: string;
  inputSchema: import('zod').ZodType;
  execute: (args: unknown, options?: ToolExecuteOptions) => Promise<unknown>;
}

export interface ChatWithToolsRequest extends ChatCompletionRequest {
  tools: Record<string, ToolDefinition>;
  maxSteps?: number;
  onEnd?: (event: {
    text: string;
    finishReason: string;
    response: { messages: Array<{ role: string; content: unknown }> };
  }) => void | Promise<void>;
}

export interface StreamEvent {
  type: 'chunk' | 'done' | 'error' | 'tool_call' | 'tool_result' | 'step';
  content?: string;
  error?: string;
  toolCall?: { id: string; name: string; arguments: Record<string, unknown> };
  toolResult?: { id: string; name?: string; result: unknown };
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
  private readonly provider: ReturnType<typeof createOpenRouterProvider> | null;
  private readonly posthogClient: PostHog | null;

  constructor(private readonly configService: ConfigService) {
    this.apiKey = this.configService.get<string>('OPENROUTER_API_KEY', '');
    const posthogApiKey = this.configService.get<string>('POSTHOG_PROJECT_API_KEY', '');
    const posthogHost = this.configService.get<string>('POSTHOG_HOST', 'https://us.i.posthog.com');

    if (!this.apiKey) {
      this.logger.warn('OPENROUTER_API_KEY not configured - AI features disabled');
      this.provider = null;
    } else {
      this.provider = createOpenRouterProvider(this.apiKey);
    }

    if (!posthogApiKey) {
      this.posthogClient = null;
      this.logger.warn('POSTHOG_PROJECT_API_KEY not configured - LLM analytics disabled');
    } else {
      this.posthogClient = new PostHog(posthogApiKey, {
        host: posthogHost,
      });
      this.logger.log('PostHog LLM analytics enabled');
    }
  }

  private withPosthogTracing<TModel>(model: TModel, analytics?: LlmAnalyticsContext): TModel {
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
  ): Parameters<typeof generateText>[0]['model'] {
    if (!this.provider) {
      throw new Error('OpenRouter not configured');
    }
    if (modelId !== OPENROUTER_CHAT_MODEL) {
      this.logger.warn(`Ignoring non-compliant model "${modelId}"; using ${OPENROUTER_CHAT_MODEL}`);
    }
    return this.withPosthogTracing(
      this.provider.chat(OPENROUTER_CHAT_MODEL),
      analytics,
    ) as unknown as Parameters<typeof generateText>[0]['model'];
  }

  isAvailable(): boolean {
    return this.provider !== null;
  }

  getGateway(): ReturnType<typeof createOpenRouterProvider> | null {
    return this.provider;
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
   * The requested model is centrally pinned to anthropic/claude-haiku-5.5.
   */
  async generateChatText(request: ChatCompletionRequest): Promise<string> {
    if (!this.provider) {
      throw new Error('OpenRouter not configured');
    }

    this.logger.debug(`Generating chat response: model=${OPENROUTER_CHAT_MODEL}`);

    const model = this.getLanguageModel(request.model, request.analytics);

    const { text } = await generateText({
      model,
      instructions: request.instructions,
      messages: request.messages,
      // Callers embed their system prompt as the first message rather than passing `instructions`.
      allowSystemInMessages: true,
      temperature: request.temperature ?? 0.7,
    });

    return text;
  }

  /**
   * Stream chat with tool calling via SSE.
   * Yields StreamEvent objects matching the desktop's ChatStreamEvent shape.
   */
  async *streamChatWithTools(request: ChatWithToolsRequest): AsyncGenerator<StreamEvent> {
    if (!this.provider) {
      yield { type: 'error', error: 'OpenRouter not configured' };
      return;
    }

    this.logger.debug(
      `Streaming chat with tools: model=${OPENROUTER_CHAT_MODEL}, tools=${Object.keys(request.tools).join(', ')}`,
    );

    const model = this.getLanguageModel(request.model, request.analytics);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const aiTools: Record<string, any> = {};
    for (const [name, def] of Object.entries(request.tools)) {
      aiTools[name] = {
        description: def.description,
        inputSchema: def.inputSchema,
        execute: async (args: unknown, options?: ToolExecuteOptions) => {
          this.logger.debug(`Executing tool: ${name}`);
          return def.execute(args, options);
        },
      };
    }

    try {
      const result = streamText({
        model,
        messages: request.messages as ModelMessage[],
        instructions: request.instructions,
        allowSystemInMessages: true,
        tools: aiTools,
        stopWhen: isStepCount(request.maxSteps ?? 3),
        onEnd: request.onEnd,
      });

      let textSinceLastToolResult = '';
      const toolCompletionRecords: ToolCompletionRecord[] = [];
      // Calls whose input failed the tool's schema never run. The model gets
      // the validation error and usually retries, so the client never sees
      // them: a rejected createArtifact would otherwise show as a failed file.
      const rejectedToolCallIds = new Set<string>();
      for await (const part of result.stream) {
        switch (part.type) {
          case 'text-delta':
            if (part.text) {
              textSinceLastToolResult += part.text;
              yield { type: 'chunk', content: part.text };
            }
            break;
          case 'tool-call':
            if (part.invalid) {
              rejectedToolCallIds.add(part.toolCallId);
              break;
            }
            yield {
              type: 'tool_call',
              toolCall: {
                id: part.toolCallId,
                name: part.toolName,
                arguments: (part.input as Record<string, unknown>) ?? {},
              },
            };
            break;
          case 'tool-result':
            textSinceLastToolResult = '';
            toolCompletionRecords.push({
              name: part.toolName,
              result: part.output,
            });
            yield {
              type: 'tool_result',
              toolResult: { id: part.toolCallId, name: part.toolName, result: part.output },
            };
            break;
          case 'tool-error':
            textSinceLastToolResult = '';
            toolCompletionRecords.push({
              name: part.toolName,
              result: { error: String(part.error) },
            });
            if (rejectedToolCallIds.has(part.toolCallId)) {
              this.logger.warn(`Rejected tool input: ${part.toolName} - ${String(part.error)}`);
              break;
            }
            this.logger.error(`Tool error: ${part.toolName} - ${String(part.error)}`);
            yield {
              type: 'tool_result',
              toolResult: {
                id: part.toolCallId,
                name: part.toolName,
                result: { error: String(part.error) },
              },
            };
            break;
          case 'error':
            yield { type: 'error', error: String(part.error) };
            break;
          default:
            break;
        }
      }

      if (toolCompletionRecords.length > 0 && !textSinceLastToolResult.trim()) {
        const recoveryText = await this.synthesizeToolCompletion(request, toolCompletionRecords);
        yield { type: 'chunk', content: recoveryText };
        await request.onEnd?.({
          text: recoveryText,
          finishReason: 'tool-completion-recovery',
          response: { messages: [{ role: 'assistant', content: recoveryText }] },
        });
      }
    } catch (error) {
      this.logger.error(`Stream error: ${String(error)}`);
      yield { type: 'error', error: error instanceof Error ? error.message : 'Stream error' };
    }
  }

  private async synthesizeToolCompletion(
    request: ChatWithToolsRequest,
    records: ToolCompletionRecord[],
  ): Promise<string> {
    const deterministicFallback = buildDeterministicToolCompletion(records);
    const lastUserMessage =
      [...request.messages].reverse().find((message) => message.role === 'user')?.content ?? '';

    try {
      const model = this.getLanguageModel(request.model, {
        ...request.analytics,
        properties: {
          ...request.analytics?.properties,
          completionRecovery: true,
          recoveredToolResultCount: records.length,
        },
      });
      const { text } = await generateText({
        model,
        instructions:
          'Write the final user-facing answer using only the supplied tool results. ' +
          'Lead with the answer, be specific and actionable, and do not mention tools, traces, ' +
          'step limits, hidden context, or this recovery instruction. If a write action was ' +
          'prepared, summarize the preview without claiming it was executed.',
        messages: [
          {
            role: 'user',
            content:
              `Original request:\n${lastUserMessage.slice(0, 4_000)}\n\n` +
              `Retrieved results:\n${serializeToolCompletionContext(records)}`,
          },
        ],
      });
      if (text.trim()) return text.trim();
      this.logger.warn('Tool completion synthesis returned empty text; using deterministic answer');
    } catch (error) {
      this.logger.warn(
        `Tool completion synthesis failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return deterministicFallback;
  }

  /**
   * Generate structured output using Zod schema (modern AI SDK pattern)
   * Uses generateText with Output.object() instead of manual JSON parsing
   */
  async generateStructuredOutput<T>(
    request: ChatCompletionRequest & { schema: ZodSchema<T> },
  ): Promise<T> {
    if (!this.provider) {
      throw new Error('OpenRouter not configured');
    }

    this.logger.debug(`Generating structured output: model=${OPENROUTER_CHAT_MODEL}`);

    const model = this.getLanguageModel(request.model, request.analytics);

    const { output } = await generateText({
      model,
      instructions: request.instructions,
      messages: request.messages,
      allowSystemInMessages: true,
      output: Output.object({ schema: request.schema }),
      temperature: request.temperature ?? 0.3,
    });

    if (output === undefined) {
      throw new Error('AI model did not return structured output');
    }

    return output;
  }
}
