import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';

const CONTEXT_GRAPH_CHANNEL = 'context-graph-events';

export interface SuggestionModifications {
  titleModified: boolean;
  descriptionModified: boolean;
  priorityModified: boolean;
  dueDateModified: boolean;
  assigneeModified: boolean;
}

export interface SuggestionReviewedEventData {
  suggestionId: string;
  organizationId: string;
  userId: string;
  action: 'approved' | 'rejected' | 'modified';
  suggestionType: string;
  originalConfidence: number;
  modifications?: SuggestionModifications;
  createdExternalTaskId?: string;
  createdExternalTaskKey?: string;
  rejectionReason?: string;
  sourceMeetingId?: string;
  assigneeUserId?: string;
}

export interface SuggestionGeneratedEventData {
  traceId: string;
  organizationId: string;
  userId: string;
  meetingId: string;
  model: string;
  suggestionsCount: number;
  inputTokens?: number;
  outputTokens?: number;
  duration: number;
  contextUsed: {
    decisionsCount: number;
    pastOutcomesCount: number;
    existingTasksCount: number;
  };
}

export interface BlockerSignalEventData {
  id: string;
  organizationId: string;
  title: string;
  description: string;
  severity: 'low' | 'medium' | 'high' | 'urgent';
  sourceType: 'meeting' | 'task' | 'decision';
  sourceId: string;
  detectedBy?: string;
  evidenceSnippet?: string;
}

@Injectable()
export class ContextPublisherService {
  private readonly logger = new Logger(ContextPublisherService.name);

  constructor(private readonly redis: RedisService) {}

  async publishSuggestionReviewed(data: SuggestionReviewedEventData): Promise<void> {
    await this.publish({
      type: 'suggestion.reviewed',
      timestamp: new Date().toISOString(),
      data,
    });
  }

  async publishSuggestionGenerated(data: SuggestionGeneratedEventData): Promise<void> {
    await this.publish({
      type: 'suggestion.generated',
      timestamp: new Date().toISOString(),
      data,
    });
  }

  async publishBlockerSignal(data: BlockerSignalEventData): Promise<void> {
    await this.publish({
      type: 'blocker.signal',
      timestamp: new Date().toISOString(),
      data,
    });
  }

  private async publish(event: { type: string; timestamp: string; data: unknown }): Promise<void> {
    if (!this.redis.isAvailable()) {
      this.logger.warn('Redis not available - context event not published');
      return;
    }

    try {
      const payload = JSON.stringify(event);
      await this.redis.publish(CONTEXT_GRAPH_CHANNEL, payload);
      this.logger.debug(`Published context event: ${event.type}`);
    } catch (error) {
      this.logger.error(`Failed to publish context event: ${event.type}`, error);
    }
  }
}
