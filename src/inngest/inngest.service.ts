import { Injectable, Logger } from '@nestjs/common';
import { inngest } from './inngest.client';
import { INNGEST_EVENTS, type LinearIssueSyncedEventData } from './inngest.types';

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
}
