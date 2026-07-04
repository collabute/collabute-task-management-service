import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import type { ToolDefinition } from '../../ai';

const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';
const TAVILY_EXTRACT_URL = 'https://api.tavily.com/extract';
const REQUEST_TIMEOUT_MS = 15_000;
const SNIPPET_MAX_CHARS = 600;
const ANSWER_MAX_CHARS = 1_500;
const PAGE_CONTENT_MAX_CHARS = 8_000;

interface TavilySearchResult {
  title?: string;
  url?: string;
  content?: string;
  published_date?: string;
}

interface TavilySearchResponse {
  answer?: string;
  results?: TavilySearchResult[];
}

interface TavilyExtractResponse {
  results?: Array<{ url?: string; raw_content?: string }>;
  failed_results?: Array<{ url?: string; error?: string }>;
}

/**
 * Web search tools for the Task AI agent, backed by the Tavily API.
 * Gracefully degrades: without TAVILY_API_KEY no tools are exposed.
 */
@Injectable()
export class WebSearchClient {
  private readonly logger = new Logger(WebSearchClient.name);
  private readonly apiKey: string | undefined;
  private warnedMissingKey = false;

  constructor(private readonly config: ConfigService) {
    this.apiKey = this.config.get<string>('TAVILY_API_KEY');
  }

  buildWebSearchTools(): Record<string, ToolDefinition> {
    if (!this.apiKey) {
      if (!this.warnedMissingKey) {
        this.warnedMissingKey = true;
        this.logger.warn('TAVILY_API_KEY is not set; web search tools are disabled');
      }
      return {};
    }

    return {
      webSearch: {
        description:
          "Search the public web for current, external information — news, documentation, competitor info, prices, library versions, or anything not available in the user's workspace. Call this when the answer depends on information outside connected integrations or likely to have changed recently. Do not use it for questions about the user's own tasks, projects, or teammates.",
        inputSchema: z.object({
          query: z.string().min(1).describe('The web search query'),
          maxResults: z.number().int().min(1).max(10).default(5),
          topic: z
            .enum(['general', 'news'])
            .default('general')
            .describe("Use 'news' for current events, otherwise 'general'"),
        }),
        execute: async (args: unknown) => this.executeSearch(this.normalizeArgs(args)),
      },
      fetchWebPage: {
        description:
          'Fetch and read the text content of a specific public web page URL (e.g. one returned by webSearch). Use for reading documentation or articles relevant to a task.',
        inputSchema: z.object({
          url: z.string().url().describe('The web page URL to fetch'),
        }),
        execute: async (args: unknown) => this.executeFetchPage(this.normalizeArgs(args)),
      },
    };
  }

  private async executeSearch(args: Record<string, unknown>): Promise<unknown> {
    const query = typeof args.query === 'string' ? args.query : '';
    const maxResults =
      typeof args.maxResults === 'number' && Number.isFinite(args.maxResults)
        ? Math.min(Math.max(Math.trunc(args.maxResults), 1), 10)
        : 5;
    const topic = args.topic === 'news' ? 'news' : 'general';

    try {
      const payload = await this.tavilyPost<TavilySearchResponse>(TAVILY_SEARCH_URL, 'webSearch', {
        query,
        max_results: maxResults,
        topic,
        search_depth: 'basic',
        include_answer: true,
      });

      return {
        type: 'web_search_results',
        query,
        answer:
          typeof payload.answer === 'string'
            ? this.truncate(payload.answer, ANSWER_MAX_CHARS).text
            : undefined,
        results: (payload.results ?? []).map((result) => ({
          title: result.title ?? '',
          url: result.url ?? '',
          snippet: this.truncate(result.content ?? '', SNIPPET_MAX_CHARS).text,
          ...(result.published_date ? { publishedDate: result.published_date } : {}),
        })),
      };
    } catch (error) {
      return this.toolError('webSearch', error);
    }
  }

  private async executeFetchPage(args: Record<string, unknown>): Promise<unknown> {
    const url = typeof args.url === 'string' ? args.url : '';

    try {
      const payload = await this.tavilyPost<TavilyExtractResponse>(
        TAVILY_EXTRACT_URL,
        'fetchWebPage',
        { urls: [url] },
      );

      const extracted = (payload.results ?? [])[0];
      if (!extracted?.raw_content) {
        const failed = (payload.failed_results ?? []).find(
          (entry) => !entry.url || entry.url === url,
        );
        return this.toolError(
          'fetchWebPage',
          new Error(failed?.error ?? `Could not extract readable content from ${url}`),
        );
      }

      const { text, truncated } = this.truncate(extracted.raw_content, PAGE_CONTENT_MAX_CHARS);
      return {
        type: 'web_page',
        url: extracted.url ?? url,
        content: text,
        ...(truncated ? { truncated: true, truncatedAt: PAGE_CONTENT_MAX_CHARS } : {}),
      };
    } catch (error) {
      return this.toolError('fetchWebPage', error);
    }
  }

  private async tavilyPost<T>(
    endpoint: string,
    toolName: string,
    body: Record<string, unknown>,
  ): Promise<T> {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      this.logger.warn(
        `Tavily ${toolName} request failed (${response.status}): ${errorBody.slice(0, 300)}`,
      );
      const error = new Error(`Web search request failed with status ${response.status}`);
      (error as Error & { httpStatus?: number }).httpStatus = response.status;
      throw error;
    }

    return (await response.json()) as T;
  }

  private truncate(text: string, maxChars: number): { text: string; truncated: boolean } {
    if (text.length <= maxChars) return { text, truncated: false };
    return { text: `${text.slice(0, maxChars)}…`, truncated: true };
  }

  private normalizeArgs(args: unknown): Record<string, unknown> {
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      return args as Record<string, unknown>;
    }
    return {};
  }

  private toolError(toolName: string, error: unknown): Record<string, unknown> {
    const httpStatus =
      error && typeof error === 'object' && typeof (error as { httpStatus?: unknown }).httpStatus === 'number'
        ? (error as { httpStatus: number }).httpStatus
        : undefined;
    const isTimeout =
      error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    this.logger.warn(`Web search tool ${toolName} failed: ${String(error)}`);
    return {
      type: 'tool_error',
      integrationType: 'web_search',
      integrationName: 'Web Search',
      toolName,
      retryable: true,
      httpStatus,
      message: isTimeout
        ? 'Web search timed out. Try again or narrow the query.'
        : error instanceof Error
          ? error.message
          : 'Web search returned an error while running this tool.',
    };
  }
}
