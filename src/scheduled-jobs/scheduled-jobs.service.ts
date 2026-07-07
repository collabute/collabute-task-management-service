import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  ExternalTasksService,
  type TaskReminderCandidate,
} from '../external-tasks/external-tasks.service';
import { InboxClient } from '../common/clients/inbox.client';
import { CronLockService } from './cron-lock.service';

const DUE_SOON_THRESHOLD_HOURS = 24;
/** Bounded concurrency for the inbox-notification fan-out within a tick. */
const NOTIFY_CONCURRENCY = 10;

type ReminderType = 'TASK_DUE_SOON' | 'TASK_OVERDUE';

/**
 * In-process scheduler for the hourly due-date reminder that used to run as
 * the Inngest `task-due-date-reminder` cron. Event-driven sync work stays on
 * Inngest. Notifications are dispatched in bounded-concurrency chunks rather
 * than serialized one-by-one, and each reminder kind is marked as sent with
 * a single batched update (only for the tasks whose notification actually
 * went out), so a partially-failed tick doesn't re-notify on the next run.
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
      const dueSoonSentIds = await this.dispatchReminders(
        dueSoon,
        'TASK_DUE_SOON',
        (candidate) => `${candidate.task.externalKey} is due soon`,
        'Due-soon',
      );
      if (dueSoonSentIds.length > 0) {
        await this.externalTasksService.markDueSoonRemindersSent(dueSoonSentIds);
      }

      const overdue = await this.externalTasksService.getTasksNeedingOverdueReminder();
      const overdueSentIds = await this.dispatchReminders(
        overdue,
        'TASK_OVERDUE',
        (candidate) => `${candidate.task.externalKey} is overdue`,
        'Overdue',
      );
      if (overdueSentIds.length > 0) {
        await this.externalTasksService.markOverdueRemindersSent(overdueSentIds);
      }

      this.logger.log(
        `Task due-date reminders processed: dueSoon=${dueSoon.length} overdue=${overdue.length}`,
      );
    });
  }

  /**
   * Sends one notification per candidate in slices of `NOTIFY_CONCURRENCY`
   * (bounded-concurrency fan-out instead of serializing every HTTP call),
   * isolating failures per candidate so one bad send doesn't stop the rest
   * of the tick. Returns the task ids whose notification actually resolved
   * non-null -- createAndEmitNotification never throws; null means the send
   * failed, and those tasks must not be marked as reminded.
   */
  private async dispatchReminders(
    candidates: TaskReminderCandidate[],
    type: ReminderType,
    buildTitle: (candidate: TaskReminderCandidate) => string,
    logLabel: string,
  ): Promise<string[]> {
    const sentTaskIds: string[] = [];

    for (let i = 0; i < candidates.length; i += NOTIFY_CONCURRENCY) {
      const chunk = candidates.slice(i, i + NOTIFY_CONCURRENCY);
      const results = await Promise.all(
        chunk.map((candidate) =>
          this.sendReminder(candidate, type, buildTitle(candidate), logLabel),
        ),
      );
      for (const taskId of results) {
        if (taskId) sentTaskIds.push(taskId);
      }
    }

    return sentTaskIds;
  }

  private async sendReminder(
    candidate: TaskReminderCandidate,
    type: ReminderType,
    title: string,
    logLabel: string,
  ): Promise<string | null> {
    if (!this.inboxClient.isAvailable()) return null;

    try {
      const notification = await this.inboxClient.createAndEmitNotification({
        userId: candidate.userId,
        organizationId: candidate.task.organizationId,
        category: 'TICKET_UPDATE',
        type,
        title,
        description: candidate.task.title,
        sourceType: 'EXTERNAL_TASK',
        sourceId: candidate.task.id,
        actionUrl: candidate.task.externalUrl,
      });
      // createAndEmitNotification never throws; it resolves null on a failed
      // send. Only stamp the task as reminded (via the caller's batched
      // mark-sent call) when a notification actually went out.
      return notification ? candidate.task.id : null;
    } catch (error) {
      this.logger.error(`${logLabel} reminder failed for task ${candidate.task.id}`, error);
      return null;
    }
  }
}
