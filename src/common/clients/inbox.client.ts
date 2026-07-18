import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface CreateNotificationInput {
  userId: string;
  organizationId: string;
  category?: 'MEETING_SUMMARY' | 'TICKET_UPDATE' | 'BLOCKER_ALERT';
  type:
    | 'SUGGESTION_CREATED'
    | 'TASK_APPROVED'
    | 'TASK_UPDATED'
    | 'TASK_CREATED'
    | 'MEETING_COMPLETED'
    | 'TRANSCRIPT_READY'
    | 'SYNC_COMPLETED'
    | 'TASK_COMMENTED'
    | 'TASK_DUE_SOON'
    | 'TASK_OVERDUE';
  title: string;
  description?: string;
  sourceType?: 'MEETING' | 'SUGGESTION' | 'EXTERNAL_TASK' | 'SYSTEM';
  sourceId?: string;
  actionUrl?: string;
  metadata?: Record<string, unknown>;
}

type CreateNotificationResponse =
  | { notification: InboxNotificationResponse }
  | { queued: true; deliveryMode: 'BATCHED' }
  | { skipped: true; reason: string };

export interface InboxNotificationResponse {
  id: string;
  title: string;
  description: string | null;
  type: string;
  sourceType: string | null;
  sourceId: string | null;
  actionUrl: string | null;
  read: boolean;
  createdAt: string;
  metadata: Record<string, unknown> | null;
}

const TIMEOUT = 10000;

/**
 * HTTP client for gateway POST /api/inbox/internal/create.
 * Creates inbox notifications and triggers meeting-service to emit via WebSocket.
 */
@Injectable()
export class InboxClient {
  private readonly logger = new Logger(InboxClient.name);
  private readonly gatewayUrl: string | undefined;
  private readonly meetingServiceUrl: string | undefined;
  private readonly internalKey: string | undefined;

  constructor(private readonly config: ConfigService) {
    this.gatewayUrl = this.config.get<string>('API_GATEWAY_URL');
    this.meetingServiceUrl = this.config.get<string>('MEETING_SERVICE_URL');
    this.internalKey = this.config.get<string>('INTERNAL_SERVICE_KEY');
  }

  isAvailable(): boolean {
    return Boolean(this.gatewayUrl && this.internalKey && this.meetingServiceUrl);
  }

  async createAndEmitNotification(
    input: CreateNotificationInput,
  ): Promise<InboxNotificationResponse | null> {
    if (!this.gatewayUrl || !this.internalKey) {
      this.logger.warn(
        'API_GATEWAY_URL or INTERNAL_SERVICE_KEY not configured, skipping inbox create',
      );
      return null;
    }

    const notification = await this.createNotification(input);
    if (!notification) return null;

    if (this.meetingServiceUrl) {
      await this.emitViaMeetingService(input.userId, notification);
    } else {
      this.logger.debug('MEETING_SERVICE_URL not configured, notification created but not emitted');
    }

    return notification;
  }

  private async createNotification(
    input: CreateNotificationInput,
  ): Promise<InboxNotificationResponse | null> {
    const url = `${this.gatewayUrl}/api/inbox/internal/create`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.internalKey && { 'x-internal-key': this.internalKey }),
        },
        body: JSON.stringify({
          userId: input.userId,
          organizationId: input.organizationId,
          type: input.type,
          category: input.category,
          title: input.title,
          description: input.description,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          actionUrl: input.actionUrl,
          metadata: input.metadata,
        }),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorBody = await response.text().catch(() => 'Unknown error');
        this.logger.error(`Gateway inbox create failed: ${response.status} - ${errorBody}`);
        return null;
      }

      const result = (await response.json()) as CreateNotificationResponse;
      if ('notification' in result) {
        return result.notification;
      }
      this.logger.debug(`Gateway inbox create did not emit immediately: ${JSON.stringify(result)}`);
      return null;
    } catch (error) {
      clearTimeout(timeoutId);
      if (error instanceof Error && error.name === 'AbortError') {
        this.logger.warn(`Gateway inbox create timeout after ${TIMEOUT}ms`);
      } else {
        this.logger.warn('Gateway inbox create failed', error);
      }
      return null;
    }
  }

  private async emitViaMeetingService(
    userId: string,
    notification: InboxNotificationResponse,
  ): Promise<void> {
    if (!this.meetingServiceUrl || !this.internalKey) return;

    const url = `${this.meetingServiceUrl}/internal/emit-inbox-notification`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.internalKey && { 'x-internal-key': this.internalKey }),
        },
        body: JSON.stringify({ userId, notification }),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        this.logger.warn(`Meeting-service emit failed: ${response.status}`);
      }
    } catch (error) {
      clearTimeout(timeoutId);
      this.logger.warn('Meeting-service emit failed', error);
    }
  }
}
