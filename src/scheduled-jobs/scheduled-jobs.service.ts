import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ExternalTasksService } from '../external-tasks/external-tasks.service';
import { InboxClient } from '../common/clients/inbox.client';
import { CronLockService } from './cron-lock.service';

const DUE_SOON_THRESHOLD_HOURS = 24;

/**
 * In-process scheduler for the hourly due-date reminder that used to run as
 * the Inngest `task-due-date-reminder` cron. Event-driven sync work stays on
 * Inngest. Each task is marked as reminded immediately after its
 * notification, so a partially-failed tick doesn't re-notify on the next run.
 */
@Injectable()
export class ScheduledJobsService {
  private readonly logger = new Logger(ScheduledJobsService.name);

  constructor(
    private readonly lock: CronLockService,
    private readonly externalTasksService: ExternalTasksService,
    private readonly inboxClient: InboxClient,
  ) {}

  @Cron('0 * * * *')
  async taskDueDateReminder(): Promise<void> {
    await this.lock.withLock('task-due-date-reminder', 3540, async () => {
      const dueSoon = await this.externalTasksService.getTasksNeedingDueSoonReminder(
        DUE_SOON_THRESHOLD_HOURS,
      );

      for (const candidate of dueSoon) {
        try {
          if (this.inboxClient.isAvailable()) {
            const notification = await this.inboxClient.createAndEmitNotification({
              userId: candidate.userId,
              organizationId: candidate.task.organizationId,
              category: 'TICKET_UPDATE',
              type: 'TASK_DUE_SOON',
              title: `${candidate.task.externalKey} is due soon`,
              description: candidate.task.title,
              sourceType: 'EXTERNAL_TASK',
              sourceId: candidate.task.id,
              actionUrl: candidate.task.externalUrl,
            });
            // createAndEmitNotification never throws; it resolves null on a failed send.
            // Only stamp the task as reminded when a notification actually went out.
            if (notification) {
              await this.externalTasksService.markDueSoonReminderSent(candidate.task.id);
            }
          }
        } catch (error) {
          this.logger.error(`Due-soon reminder failed for task ${candidate.task.id}`, error);
        }
      }

      const overdue = await this.externalTasksService.getTasksNeedingOverdueReminder();

      for (const candidate of overdue) {
        try {
          if (this.inboxClient.isAvailable()) {
            const notification = await this.inboxClient.createAndEmitNotification({
              userId: candidate.userId,
              organizationId: candidate.task.organizationId,
              category: 'TICKET_UPDATE',
              type: 'TASK_OVERDUE',
              title: `${candidate.task.externalKey} is overdue`,
              description: candidate.task.title,
              sourceType: 'EXTERNAL_TASK',
              sourceId: candidate.task.id,
              actionUrl: candidate.task.externalUrl,
            });
            // createAndEmitNotification never throws; it resolves null on a failed send.
            // Only stamp the task as reminded when a notification actually went out.
            if (notification) {
              await this.externalTasksService.markOverdueReminderSent(candidate.task.id);
            }
          }
        } catch (error) {
          this.logger.error(`Overdue reminder failed for task ${candidate.task.id}`, error);
        }
      }

      this.logger.log(
        `Task due-date reminders processed: dueSoon=${dueSoon.length} overdue=${overdue.length}`,
      );
    });
  }
}
