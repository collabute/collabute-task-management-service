import { z } from 'zod';

// ── Request schemas ─────────────────────────────────────────

export const TaskInsightRequestSchema = z.object({
  providerType: z
    .string()
    .transform((s) => s.toUpperCase())
    .pipe(z.enum(['LINEAR', 'JIRA'])),
});

export type TaskInsightRequest = z.infer<typeof TaskInsightRequestSchema>;

const RetrievalConfigSchema = z.object({
  mode: z.enum(['auto', 'always', 'never']).default('auto'),
  surface: z.string().optional(),
  maxChunks: z.number().optional(),
  taskId: z.string().optional(),
}).optional();

export const TaskChatRequestSchema = z.object({
  taskId: z.string().min(1),
  message: z.string().max(2000).optional(),
  conversationId: z.string().optional(),
  providerType: z
    .string()
    .transform((s) => s.toUpperCase())
    .pipe(z.enum(['LINEAR', 'JIRA'])),
  retrieval: RetrievalConfigSchema,
});

export type TaskChatRequest = z.infer<typeof TaskChatRequestSchema>;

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

export interface TaskChatStreamEvent {
  type: 'chunk' | 'done' | 'error' | 'tool_call' | 'tool_result' | 'step' | 'retrieval_summary';
  content?: string;
  error?: string;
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
