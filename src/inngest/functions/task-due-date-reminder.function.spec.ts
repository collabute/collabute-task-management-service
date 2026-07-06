import { createTaskDueDateReminderFunction } from './task-due-date-reminder.function';

describe('createTaskDueDateReminderFunction', () => {
  function makeStep() {
    return { run: jest.fn(async (_name: string, fn: () => Promise<unknown>) => fn()) };
  }

  it('sends a TASK_DUE_SOON notification for each due-soon candidate and marks it sent', async () => {
    const task = { id: 'task_1', externalKey: 'ENG-1', title: 'Fix bug', externalUrl: 'https://linear.app/x' };
    const externalTasksService = {
      getTasksNeedingDueSoonReminder: jest.fn().mockResolvedValue([{ task, userId: 'user_1' }]),
      getTasksNeedingOverdueReminder: jest.fn().mockResolvedValue([]),
      markDueSoonReminderSent: jest.fn().mockResolvedValue(undefined),
      markOverdueReminderSent: jest.fn().mockResolvedValue(undefined),
    };
    const inboxClient = {
      isAvailable: jest.fn().mockReturnValue(true),
      createAndEmitNotification: jest.fn().mockResolvedValue({ id: 'notif_1' }),
    };

    const fn = createTaskDueDateReminderFunction(externalTasksService as never, inboxClient as never);
    const step = makeStep();

    await (fn as unknown as { fn: (args: unknown) => Promise<unknown> }).fn({ step, logger: console });

    expect(inboxClient.createAndEmitNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user_1',
        type: 'TASK_DUE_SOON',
        category: 'TICKET_UPDATE',
        sourceId: 'task_1',
        actionUrl: 'https://linear.app/x',
      }),
    );
    expect(externalTasksService.markDueSoonReminderSent).toHaveBeenCalledWith('task_1');
  });

  it('sends a TASK_OVERDUE notification for each overdue candidate and marks it sent', async () => {
    const task = { id: 'task_2', externalKey: 'ENG-2', title: 'Ship feature', externalUrl: 'https://linear.app/y' };
    const externalTasksService = {
      getTasksNeedingDueSoonReminder: jest.fn().mockResolvedValue([]),
      getTasksNeedingOverdueReminder: jest.fn().mockResolvedValue([{ task, userId: 'user_2' }]),
      markDueSoonReminderSent: jest.fn().mockResolvedValue(undefined),
      markOverdueReminderSent: jest.fn().mockResolvedValue(undefined),
    };
    const inboxClient = {
      isAvailable: jest.fn().mockReturnValue(true),
      createAndEmitNotification: jest.fn().mockResolvedValue({ id: 'notif_2' }),
    };

    const fn = createTaskDueDateReminderFunction(externalTasksService as never, inboxClient as never);
    const step = makeStep();

    await (fn as unknown as { fn: (args: unknown) => Promise<unknown> }).fn({ step, logger: console });

    expect(inboxClient.createAndEmitNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user_2', type: 'TASK_OVERDUE', sourceId: 'task_2' }),
    );
    expect(externalTasksService.markOverdueReminderSent).toHaveBeenCalledWith('task_2');
  });

  it('does nothing when there are no candidates', async () => {
    const externalTasksService = {
      getTasksNeedingDueSoonReminder: jest.fn().mockResolvedValue([]),
      getTasksNeedingOverdueReminder: jest.fn().mockResolvedValue([]),
      markDueSoonReminderSent: jest.fn(),
      markOverdueReminderSent: jest.fn(),
    };
    const inboxClient = {
      isAvailable: jest.fn().mockReturnValue(true),
      createAndEmitNotification: jest.fn(),
    };

    const fn = createTaskDueDateReminderFunction(externalTasksService as never, inboxClient as never);
    const step = makeStep();

    await (fn as unknown as { fn: (args: unknown) => Promise<unknown> }).fn({ step, logger: console });

    expect(inboxClient.createAndEmitNotification).not.toHaveBeenCalled();
  });

  it('skips sending and marking when the inbox client is unavailable', async () => {
    const task = { id: 'task_3', externalKey: 'ENG-3', title: 'Do thing', externalUrl: 'https://linear.app/z' };
    const externalTasksService = {
      getTasksNeedingDueSoonReminder: jest.fn().mockResolvedValue([{ task, userId: 'user_3' }]),
      getTasksNeedingOverdueReminder: jest.fn().mockResolvedValue([]),
      markDueSoonReminderSent: jest.fn().mockResolvedValue(undefined),
      markOverdueReminderSent: jest.fn().mockResolvedValue(undefined),
    };
    const inboxClient = {
      isAvailable: jest.fn().mockReturnValue(false),
      createAndEmitNotification: jest.fn(),
    };

    const fn = createTaskDueDateReminderFunction(externalTasksService as never, inboxClient as never);
    const step = makeStep();

    await (fn as unknown as { fn: (args: unknown) => Promise<unknown> }).fn({ step, logger: console });

    expect(inboxClient.createAndEmitNotification).not.toHaveBeenCalled();
    expect(externalTasksService.markDueSoonReminderSent).not.toHaveBeenCalled();
  });
});
