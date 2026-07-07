import { ScheduledJobsService } from './scheduled-jobs.service';
import type { CronLockService } from './cron-lock.service';
import type { ExternalTasksService } from '../external-tasks/external-tasks.service';
import type { InboxClient } from '../common/clients/inbox.client';

describe('ScheduledJobsService', () => {
  // Pass-through lock: always acquired, mirrors CronLockService's error swallowing.
  const lock = {
    withLock: jest.fn(async (_job: string, _ttl: number, fn: () => Promise<void>) => {
      await fn().catch(() => undefined);
    }),
  } as unknown as CronLockService;

  function makeService(
    externalTasksService: Record<string, jest.Mock>,
    inboxClient: Record<string, jest.Mock>,
  ) {
    return new ScheduledJobsService(
      lock,
      externalTasksService as unknown as ExternalTasksService,
      inboxClient as unknown as InboxClient,
    );
  }

  it('sends a TASK_DUE_SOON notification for each due-soon candidate and marks it sent', async () => {
    const task = { id: 'task_1', externalKey: 'ENG-1', title: 'Fix bug', externalUrl: 'https://linear.app/x' };
    const externalTasksService = {
      getTasksNeedingDueSoonReminder: jest.fn().mockResolvedValue([{ task, userId: 'user_1' }]),
      getTasksNeedingOverdueReminder: jest.fn().mockResolvedValue([]),
      markDueSoonRemindersSent: jest.fn().mockResolvedValue(undefined),
      markOverdueRemindersSent: jest.fn().mockResolvedValue(undefined),
    };
    const inboxClient = {
      isAvailable: jest.fn().mockReturnValue(true),
      createAndEmitNotification: jest.fn().mockResolvedValue({ id: 'notif_1' }),
    };

    await makeService(externalTasksService, inboxClient).taskDueDateReminder();

    expect(inboxClient.createAndEmitNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user_1',
        type: 'TASK_DUE_SOON',
        category: 'TICKET_UPDATE',
        sourceId: 'task_1',
        actionUrl: 'https://linear.app/x',
      }),
    );
    expect(externalTasksService.markDueSoonRemindersSent).toHaveBeenCalledWith(['task_1']);
    expect(externalTasksService.markOverdueRemindersSent).not.toHaveBeenCalled();
  });

  it('sends a TASK_OVERDUE notification for each overdue candidate and marks it sent', async () => {
    const task = { id: 'task_2', externalKey: 'ENG-2', title: 'Ship feature', externalUrl: 'https://linear.app/y' };
    const externalTasksService = {
      getTasksNeedingDueSoonReminder: jest.fn().mockResolvedValue([]),
      getTasksNeedingOverdueReminder: jest.fn().mockResolvedValue([{ task, userId: 'user_2' }]),
      markDueSoonRemindersSent: jest.fn().mockResolvedValue(undefined),
      markOverdueRemindersSent: jest.fn().mockResolvedValue(undefined),
    };
    const inboxClient = {
      isAvailable: jest.fn().mockReturnValue(true),
      createAndEmitNotification: jest.fn().mockResolvedValue({ id: 'notif_2' }),
    };

    await makeService(externalTasksService, inboxClient).taskDueDateReminder();

    expect(inboxClient.createAndEmitNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user_2', type: 'TASK_OVERDUE', sourceId: 'task_2' }),
    );
    expect(externalTasksService.markOverdueRemindersSent).toHaveBeenCalledWith(['task_2']);
    expect(externalTasksService.markDueSoonRemindersSent).not.toHaveBeenCalled();
  });

  it('does nothing when there are no candidates', async () => {
    const externalTasksService = {
      getTasksNeedingDueSoonReminder: jest.fn().mockResolvedValue([]),
      getTasksNeedingOverdueReminder: jest.fn().mockResolvedValue([]),
      markDueSoonRemindersSent: jest.fn(),
      markOverdueRemindersSent: jest.fn(),
    };
    const inboxClient = {
      isAvailable: jest.fn().mockReturnValue(true),
      createAndEmitNotification: jest.fn(),
    };

    await makeService(externalTasksService, inboxClient).taskDueDateReminder();

    expect(inboxClient.createAndEmitNotification).not.toHaveBeenCalled();
    expect(externalTasksService.markDueSoonRemindersSent).not.toHaveBeenCalled();
    expect(externalTasksService.markOverdueRemindersSent).not.toHaveBeenCalled();
  });

  it('skips sending and marking when the inbox client is unavailable', async () => {
    const task = { id: 'task_3', externalKey: 'ENG-3', title: 'Do thing', externalUrl: 'https://linear.app/z' };
    const externalTasksService = {
      getTasksNeedingDueSoonReminder: jest.fn().mockResolvedValue([{ task, userId: 'user_3' }]),
      getTasksNeedingOverdueReminder: jest.fn().mockResolvedValue([]),
      markDueSoonRemindersSent: jest.fn().mockResolvedValue(undefined),
      markOverdueRemindersSent: jest.fn().mockResolvedValue(undefined),
    };
    const inboxClient = {
      isAvailable: jest.fn().mockReturnValue(false),
      createAndEmitNotification: jest.fn(),
    };

    await makeService(externalTasksService, inboxClient).taskDueDateReminder();

    expect(inboxClient.createAndEmitNotification).not.toHaveBeenCalled();
    expect(externalTasksService.markDueSoonRemindersSent).not.toHaveBeenCalled();
  });

  it('continues with remaining candidates when one notification fails, marking only the successful one', async () => {
    const taskA = { id: 'task_a', externalKey: 'ENG-4', title: 'A', externalUrl: 'https://linear.app/a' };
    const taskB = { id: 'task_b', externalKey: 'ENG-5', title: 'B', externalUrl: 'https://linear.app/b' };
    const externalTasksService = {
      getTasksNeedingDueSoonReminder: jest
        .fn()
        .mockResolvedValue([
          { task: taskA, userId: 'user_a' },
          { task: taskB, userId: 'user_b' },
        ]),
      getTasksNeedingOverdueReminder: jest.fn().mockResolvedValue([]),
      markDueSoonRemindersSent: jest.fn().mockResolvedValue(undefined),
      markOverdueRemindersSent: jest.fn().mockResolvedValue(undefined),
    };
    const inboxClient = {
      isAvailable: jest.fn().mockReturnValue(true),
      // InboxClient.createAndEmitNotification never rejects; a failed send resolves null.
      createAndEmitNotification: jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'notif_b' }),
    };

    await makeService(externalTasksService, inboxClient).taskDueDateReminder();

    expect(externalTasksService.markDueSoonRemindersSent).toHaveBeenCalledTimes(1);
    const [markedIds] = externalTasksService.markDueSoonRemindersSent.mock.calls[0];
    expect(markedIds).not.toContain('task_a');
    expect(markedIds).toContain('task_b');
  });

  it('dispatches notifications in bounded-concurrency chunks, not all at once', async () => {
    const candidates = Array.from({ length: 23 }, (_, i) => ({
      task: {
        id: `task_${i}`,
        externalKey: `ENG-${i}`,
        title: `Task ${i}`,
        externalUrl: `https://linear.app/${i}`,
      },
      userId: `user_${i}`,
    }));
    const externalTasksService = {
      getTasksNeedingDueSoonReminder: jest.fn().mockResolvedValue(candidates),
      getTasksNeedingOverdueReminder: jest.fn().mockResolvedValue([]),
      markDueSoonRemindersSent: jest.fn().mockResolvedValue(undefined),
      markOverdueRemindersSent: jest.fn().mockResolvedValue(undefined),
    };

    let inFlight = 0;
    let maxInFlight = 0;
    const inboxClient = {
      isAvailable: jest.fn().mockReturnValue(true),
      createAndEmitNotification: jest.fn(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        return { id: 'notif' };
      }),
    };

    await makeService(externalTasksService, inboxClient).taskDueDateReminder();

    expect(inboxClient.createAndEmitNotification).toHaveBeenCalledTimes(23);
    expect(maxInFlight).toBeLessThanOrEqual(10);
    expect(externalTasksService.markDueSoonRemindersSent).toHaveBeenCalledTimes(1);
    const [markedIds] = externalTasksService.markDueSoonRemindersSent.mock.calls[0];
    expect(markedIds).toHaveLength(23);
  });
});
