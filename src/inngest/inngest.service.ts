import { Injectable, Logger } from '@nestjs/common';
import { inngest } from './inngest.client';
import {
  INNGEST_EVENTS,
  type LinearIssueSyncedEventData,
  type ExternalWebhookReceivedEventData,
  type ExternalTaskSyncRequestedEventData,
  type UserNotificationRequestedEventData,
} from './inngest.types';

@Injectable()
export class InngestService {
  private readonly logger = new Logger(InngestService.name);

  async emitLinearIssueSynced(data: LinearIssueSyncedEventData): Promise<void> {
    try {
      await inngest.send({ name: INNGEST_EVENTS.LINEAR_ISSUE_SYNCED, data });
      this.logger.debug(`Emitted ${INNGEST_EVENTS.LINEAR_ISSUE_SYNCED} for task ${data.taskId}`);
    } catch (error) {
      this.logger.error('Failed to emit linear issue synced event', error);
    }
  }

  async emitExternalWebhookReceived(data: ExternalWebhookReceivedEventData): Promise<void> {
    try {
      await inngest.send({
        name: INNGEST_EVENTS.EXTERNAL_WEBHOOK_RECEIVED,
        data,
      });
      this.logger.debug(
        `Emitted ${INNGEST_EVENTS.EXTERNAL_WEBHOOK_RECEIVED} for ${data.eventType}`,
      );
    } catch (error) {
      this.logger.error('Failed to emit external webhook received event', error);
    }
  }

  async emitExternalTaskSyncRequested(data: ExternalTaskSyncRequestedEventData): Promise<void> {
    try {
      await inngest.send({
        name: INNGEST_EVENTS.EXTERNAL_TASK_SYNC_REQUESTED,
        data,
      });
      this.logger.debug(
        `Emitted ${INNGEST_EVENTS.EXTERNAL_TASK_SYNC_REQUESTED} for org ${data.organizationId}`,
      );
    } catch (error) {
      this.logger.error('Failed to emit external task sync requested event', error);
    }
  }

  /** Emit a debounced sync event (webhook-triggered, batches rapid changes) */
  async emitExternalTaskSyncDebounced(data: ExternalTaskSyncRequestedEventData): Promise<void> {
    try {
      await inngest.send({
        name: INNGEST_EVENTS.EXTERNAL_TASK_SYNC_DEBOUNCED,
        data,
      });
      this.logger.debug(
        `Emitted ${INNGEST_EVENTS.EXTERNAL_TASK_SYNC_DEBOUNCED} for org ${data.organizationId}`,
      );
    } catch (error) {
      this.logger.error('Failed to emit debounced external task sync event', error);
    }
  }

  async emitUserNotificationRequested(data: UserNotificationRequestedEventData): Promise<void> {
    try {
      await inngest.send({
        name: INNGEST_EVENTS.USER_NOTIFICATION_REQUESTED,
        data,
      });
      this.logger.debug(
        `Emitted ${INNGEST_EVENTS.USER_NOTIFICATION_REQUESTED} for user ${data.userId}`,
      );
    } catch (error) {
      this.logger.error('Failed to emit user notification requested event', error);
    }
  }

}
