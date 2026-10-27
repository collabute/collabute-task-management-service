import type { ChatArtifactProgress } from '../common/clients/chat-artifacts.client';
import { z } from 'zod';

// ── Request schemas ─────────────────────────────────────────

export const TaskInsightRequestSchema = z.object({
  providerType: z
    .string()
    .transform((s) => s.toUpperCase())
    .pipe(z.enum(['LINEAR', 'JIRA'])),
});

export type TaskInsightRequest = z.infer<typeof TaskInsightRequestSchema>;

const LegacyRetrievalConfigSchema = z
  .object({
    mode: z.enum(['auto', 'always', 'never']).default('auto'),
    surface: z.string().optional(),
    maxChunks: z.number().int().positive().optional(),
    taskId: z.string().optional(),
  })
  .passthrough();

const MemoryFirstRetrievalConfigSchema = z
  .object({
    mode: z.literal('memory_first'),
    contextScope: z.enum(['home', 'meeting', 'task', 'task-list']),
    query: z.string().trim().min(1),
    meetingId: z.string().trim().min(1).optional(),
    taskId: z.string().trim().min(1).optional(),
    thresholds: z.object({
      minScoreToAnswer: z.number().min(0).max(1),
      minItemsToSkipFallback: z.number().int().min(1),
    }),
    limits: z.object({
      memoryTopK: z.number().int().min(1).max(50),
      fallbackTopK: z.number().int().min(1).max(50),
    }),
  })
  .superRefine((value, ctx) => {
    if (value.contextScope === 'meeting' && !value.meetingId) {
      ctx.addIssue({
        code: 'custom',
        path: ['meetingId'],
        message: 'meetingId is required when contextScope is "meeting"',
      });
    }

    if (value.contextScope === 'task' && !value.taskId) {
      ctx.addIssue({
        code: 'custom',
        path: ['taskId'],
        message: 'taskId is required when contextScope is "task"',
      });
    }
  })
  .passthrough();

const RetrievalConfigSchema = z
  .union([MemoryFirstRetrievalConfigSchema, LegacyRetrievalConfigSchema])
  .optional();

// Single source of truth for mentionable integrations. task-ai.service.ts imports the
// inferred IntegrationMentionProvider type below (see its integrationMentionLabel switch).
export const IntegrationMentionProviderSchema = z.enum([
  'google_calendar',
  'linear',
  'jira',
  'slack',
  'vercel',
  'github',
  'posthog',
  'notion',
]);

export type IntegrationMentionProvider = z.infer<typeof IntegrationMentionProviderSchema>;

const ProviderContextSchema = z
  .object({
    mentionedIntegrations: z.array(IntegrationMentionProviderSchema).optional(),
    posthog: z
      .object({
        projectId: z.string().min(1).optional(),
      })
      .optional(),
  })
  .optional();

export const TaskChatRequestSchema = z.object({
  taskId: z.string().min(1),
  message: z.string().max(2000).optional(),
  conversationId: z.string().optional(),
  providerContext: ProviderContextSchema,
  providerType: z
    .string()
    .transform((s) => s.toUpperCase())
    .pipe(z.enum(['LINEAR', 'JIRA'])),
  retrieval: RetrievalConfigSchema,
});

export type TaskChatRequest = z.infer<typeof TaskChatRequestSchema>;
export const TaskChatBodySchema = TaskChatRequestSchema.omit({ taskId: true });
export type TaskChatBody = z.infer<typeof TaskChatBodySchema>;

// ── Task-list-level chat (no specific taskId) ───────────────

const SuggestionContextSchema = z.object({
  suggestionId: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  priority: z.string().nullable(),
  assigneeName: z.string().nullable(),
  triageTier: z.string().nullable(),
  dueDate: z.string().nullable(),
});

const SuggestionSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  priority: z.string().nullable(),
  assigneeName: z.string().nullable(),
  triageTier: z.string().nullable(),
});

export const TaskListChatRequestSchema = z.object({
  message: z.string().min(1).max(4000),
  conversationId: z.string().optional(),
  providerContext: ProviderContextSchema,
  providerType: z
    .string()
    .transform((s) => s.toUpperCase())
    .pipe(z.enum(['LINEAR', 'JIRA'])),
  retrieval: RetrievalConfigSchema,
  suggestionContext: SuggestionContextSchema.optional(),
  suggestions: z.array(SuggestionSummarySchema).optional(),
});

export type TaskListChatRequest = z.infer<typeof TaskListChatRequestSchema>;
export type SuggestionContext = z.infer<typeof SuggestionContextSchema>;
export type SuggestionSummary = z.infer<typeof SuggestionSummarySchema>;

// ── Response types ──────────────────────────────────────────

export interface TaskInsightSuggestion {
  label: string;
  prompt: string;
}

export interface TaskInsightResponse {
  insight: string;
  suggestions: TaskInsightSuggestion[];
  stale: boolean;
}

export interface TaskStreamStepInfo {
  id: string;
  key: string;
  label: string;
  status: 'started' | 'complete' | 'error';
  source: 'system' | 'context' | 'tool' | 'model';
  toolCallId?: string;
  detail?: string;
}

export interface TaskChatStreamEvent {
  type:
    | 'chunk'
    | 'done'
    | 'error'
    | 'tool_call'
    | 'tool_result'
    | 'step'
    | 'retrieval_summary'
    | 'conversation_id'
    | 'artifact';
  content?: string;
  error?: string;
  step?: TaskStreamStepInfo;
  toolCall?: {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  };
  toolResult?: {
    id: string;
    name?: string;
    result: unknown;
  };
  retrievalSummary?: {
    sources: string[];
    confidence: number;
  };
  /** createArtifact progress, relayed from meeting-service. */
  artifact?: ChatArtifactProgress;
  // Emitted once at stream start so clients can capture the id before any
  // chunk/tool event. The same id is also carried on `done.content` for
  // back-compat with the desktop client.
  conversationId?: string;
}

// ── Internal context ────────────────────────────────────────

export interface TaskContext {
  id: string;
  externalKey: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  assigneeName: string | null;
  dueDate: Date | null;
  providerType: string;
  createdAt: Date;
  externalUpdatedAt: Date | null;
  comments: Array<{
    author: string | null;
    body: string;
    createdAt: Date | null;
  }>;
}
