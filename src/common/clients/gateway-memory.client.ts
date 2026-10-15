import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type MemoryIntentType =
  | 'chat'
  | 'qa'
  | 'summary'
  | 'title'
  | 'topic_extraction'
  | 'decision_extraction'
  | 'suggestion_ai'
  | 'suggestion_generation'
  | 'triage'
  | 'message_evaluation'
  | 'calendar_reminder';

export interface MemoryInjectionRequest {
  userId: string;
  organizationId: string;
  intentType: MemoryIntentType;
  query?: string;
  embedding?: number[];
  meetingId?: string;
  channelId?: string;
}

export interface MemoryInjectionResponse {
  systemPromptAddendum: string;
  structuredContext: Record<string, unknown>;
  confidence: number;
  sources: string[];
}

export interface EmbedResponse {
  embeddings: number[][];
}

export interface AutoAssignMemberContext {
  userId: string;
  name: string;
  email: string | null;
  assignedTaskCount: number;
  completedSimilarTasks: number;
  meetingParticipation: number;
  recentDecisionCount: number;
  topicExpertiseScore: number;
}

export interface AutoAssignContextResponse {
  memberContexts: AutoAssignMemberContext[];
}

export type TrustOutcome = 'accepted' | 'edited' | 'dismissed';
export type TrustLevel = 'learning' | 'low' | 'medium' | 'high';
export type TrustPolicy = 'ask_first' | 'confirm_preview' | 'auto_execute_reversible';
export type TrustToolRisk = 'read' | 'mutate_internal' | 'mutate_external' | 'destructive';

export interface TrustProfile {
  score: number;
  level: TrustLevel;
  policy: TrustPolicy;
  reasons: string[];
  outcomes: {
    accepted: number;
    edited: number;
    dismissed: number;
    total: number;
    windowDays: number;
  };
  requirements: {
    minOutcomesRequired: number;
    minActiveDaysRequired: number;
  };
}

export interface AutonomyDecision {
  allowed: boolean;
  mode: 'ask_first' | 'confirm_preview' | 'auto_execute';
  reason: string;
  reasons: string[];
  trust: TrustProfile;
}

export interface TrustOutcomeRecordRequest {
  userId: string;
  organizationId: string;
  outcome: TrustOutcome;
  actionKind: string;
  surface: string;
  toolRisk?: TrustToolRisk;
  provider?: string;
  targetType?: string;
  targetId?: string;
  autoExecuted?: boolean;
  metadata?: Record<string, unknown>;
  occurredAt?: string;
}

export interface TrustEvaluationRequest {
  userId: string;
  organizationId: string;
  actionKind: string;
  surface: string;
  toolRisk: TrustToolRisk;
  provider?: string;
  reversible: boolean;
  destructive?: boolean;
  bulk?: boolean;
  ambiguous?: boolean;
  confidence?: number;
}

const TIMEOUT = 5000;

const TRUST_UNAVAILABLE_PROFILE: TrustProfile = {
  score: 54,
  level: 'learning',
  policy: 'ask_first',
  reasons: ['Trust evaluation is unavailable, so confirmation is required.'],
  outcomes: {
    accepted: 0,
    edited: 0,
    dismissed: 0,
    total: 0,
    windowDays: 30,
  },
  requirements: {
    minOutcomesRequired: 6,
    minActiveDaysRequired: 2,
  },
};

/**
 * Client for gateway memory + embedding endpoints.
 * Graceful fallback: returns empty results on failure, never blocks AI calls.
 */
@Injectable()
export class GatewayMemoryClient {
  private readonly logger = new Logger(GatewayMemoryClient.name);
  private readonly gatewayUrl: string;
  private readonly internalKey: string;

  constructor(private readonly config: ConfigService) {
    // Deployments set API_GATEWAY_URL (the convention used by every other
    // client here and across services); GATEWAY_URL is the local-dev name.
    // Reading only GATEWAY_URL silently fell back to localhost in prod/dev,
    // so all memory/auto-assign calls failed with "fetch failed".
    this.gatewayUrl =
      this.config.get<string>('GATEWAY_URL') ??
      this.config.get<string>('API_GATEWAY_URL') ??
      'http://localhost:8080';
    this.internalKey = this.config.get<string>('INTERNAL_SERVICE_KEY') ?? '';
  }

  /** The user's folder instructions for a task: guidance they set on its folders. */
  async getFolderInstructions(request: {
    userId: string;
    taskId: string;
  }): Promise<Array<{ name: string; instructions: string }>> {
    try {
      const response = await this.post<{
        folders?: Array<{ name: string; instructions: string }>;
      }>('/internal/context/folder-instructions', request);
      return response.folders ?? [];
    } catch (error) {
      this.logger.warn('Folder instructions lookup failed', error);
      return [];
    }
  }

  /** Fetch memory context for an AI intent */
  async getMemory(request: MemoryInjectionRequest): Promise<MemoryInjectionResponse> {
    try {
      return await this.post<MemoryInjectionResponse>('/internal/context/memory', request);
    } catch (error) {
      this.logger.warn(`Memory injection failed for intent=${request.intentType}`, error);
      return {
        systemPromptAddendum: '',
        structuredContext: {},
        confidence: 0,
        sources: [],
      };
    }
  }

  /** Generate embeddings via gateway (cached) */
  async embed(texts: string[]): Promise<number[][]> {
    try {
      const result = await this.post<EmbedResponse>('/internal/context/embed', {
        texts,
      });
      return result.embeddings;
    } catch (error) {
      this.logger.warn('Embedding request failed', error);
      return [];
    }
  }

  /** Fetch team member assignment context for auto-assign */
  async getAutoAssignContext(request: {
    organizationId: string;
    taskTitle: string;
    taskDescription?: string;
  }): Promise<AutoAssignContextResponse> {
    try {
      return await this.post<AutoAssignContextResponse>('/internal/context/auto-assign', request);
    } catch (error) {
      this.logger.warn('Auto-assign context fetch failed', error);
      return { memberContexts: [] };
    }
  }

  /** Record a canonical suggestion outcome for trust scoring. */
  async recordTrustOutcome(
    request: TrustOutcomeRecordRequest,
  ): Promise<{ recorded: number; trust?: TrustProfile }> {
    try {
      return await this.post<{ recorded: number; trust: TrustProfile }>(
        '/internal/context/trust/outcome',
        request,
      );
    } catch (error) {
      this.logger.warn(
        `Trust outcome recording failed for action=${request.actionKind} outcome=${request.outcome}`,
        error,
      );
      return { recorded: 0 };
    }
  }

  /** Evaluate whether a prepared action may auto-execute. */
  async evaluateTrust(request: TrustEvaluationRequest): Promise<AutonomyDecision> {
    try {
      return await this.post<AutonomyDecision>('/internal/context/trust/evaluate', request);
    } catch (error) {
      this.logger.warn(`Trust evaluation failed for action=${request.actionKind}`, error);
      return {
        allowed: false,
        mode: 'ask_first',
        reason: 'Trust evaluation is unavailable.',
        reasons: [...TRUST_UNAVAILABLE_PROFILE.reasons],
        trust: TRUST_UNAVAILABLE_PROFILE,
      };
    }
  }

  /** Generate embedding for a single text */
  async embedOne(text: string): Promise<number[] | null> {
    const results = await this.embed([text]);
    return results[0] ?? null;
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const url = `${this.gatewayUrl}${path}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-key': this.internalKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorBody = await response.text().catch(() => 'Unknown error');
        throw new Error(`Gateway ${path} failed: ${response.status} - ${errorBody}`);
      }

      return response.json() as Promise<T>;
    } catch (error) {
      clearTimeout(timeoutId);

      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error(`Gateway ${path} timeout after ${TIMEOUT}ms`);
      }

      throw error;
    }
  }
}
