import { inngest } from '../inngest.client';
import type { ExternalTasksService } from '../../external-tasks/external-tasks.service';
import type { InboxClient } from '../../common/clients/inbox.client';

const DUE_SOON_THRESHOLD_HOURS = 24;

/**
 * Hourly cron: notify users about tasks due soon or overdue, and mark each as
 * reminded so subsequent runs don't re-notify. Uses the task's id (not an
 * array index) in each step name so a retry after a partial failure only
 * re-runs steps that didn't already succeed.
 */
export function createTaskDueDateReminderFunction(
  externalTasksService: ExternalTasksService,
  inboxClient: InboxClient,
) {
  return inngest.createFunction(
    { id: 'task-due-date-reminder', retries: 1 },
    { cron: '0 * * * *' },
    async ({ step, logger }) => {
      const dueSoon = await step.run('find-due-soon', () =>
        externalTasksService.getTasksNeedingDueSoonReminder(DUE_SOON_THRESHOLD_HOURS),
      );

      for (const candidate of dueSoon) {
        await step.run(`notify-due-soon-${candidate.task.id}`, async () => {
          if (!inboxClient.isAvailable()) return;
          await inboxClient.createAndEmitNotification({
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
          await externalTasksService.markDueSoonReminderSent(candidate.task.id);
        });
      }

      const overdue = await step.run('find-overdue', () =>
        externalTasksService.getTasksNeedingOverdueReminder(),
      );

      for (const candidate of overdue) {
        await step.run(`notify-overdue-${candidate.task.id}`, async () => {
          if (!inboxClient.isAvailable()) return;
          await inboxClient.createAndEmitNotification({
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
          await externalTasksService.markOverdueReminderSent(candidate.task.id);
        });
      }

      logger.info('Task due-date reminders processed', {
        dueSoon: dueSoon.length,
        overdue: overdue.length,
      });

      return { dueSoon: dueSoon.length, overdue: overdue.length };
    },
  );
}
