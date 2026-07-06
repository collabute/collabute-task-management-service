jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock_cuid',
  init: () => () => 'mock_cuid',
  getConstants: () => ({}),
  isCuid: () => true,
}));

import {
  disconnectedExternalTaskSyncStatus,
  mapConnectionToExternalTaskSyncStatus,
  type ExternalTaskSyncStatus,
} from './external-task-sync-status.util';
import { ExternalTasksService } from './external-tasks.service';
import { externalTasks, providerUserMappings } from '../database/schema';

describe('ExternalTasksService sync status mapping', () => {
  const mockConnection = {
    syncInProgress: true,
    syncStartedAt: new Date('2026-05-30T10:00:00.000Z'),
    lastSyncSucceededAt: new Date('2026-05-29T10:00:00.000Z'),
    lastSyncError: null,
    syncEnabled: true,
    providerType: 'LINEAR' as const,
  };

  it('maps connection fields to ExternalTaskSyncStatus', () => {
    const status: ExternalTaskSyncStatus =
      mapConnectionToExternalTaskSyncStatus(mockConnection);

    expect(status).toEqual({
      inProgress: true,
      syncStartedAt: '2026-05-30T10:00:00.000Z',
      lastSyncedAt: '2026-05-29T10:00:00.000Z',
      lastSyncError: null,
      syncEnabled: true,
      providerType: 'LINEAR',
    });
  });

  it('returns disabled status when no connection exists', () => {
    const status = disconnectedExternalTaskSyncStatus('LINEAR' as never);

    expect(status.inProgress).toBe(false);
    expect(status.syncEnabled).toBe(false);
    expect(status.lastSyncedAt).toBeNull();
  });
});

function createDbMock() {
  const selectWhere = jest.fn();
  const selectInnerJoin = jest.fn(() => ({ where: selectWhere }));
  const selectFrom = jest.fn(() => ({ innerJoin: selectInnerJoin }));
  const select = jest.fn(() => ({ from: selectFrom }));

  const updateWhere = jest.fn().mockResolvedValue(undefined);
  const updateSet = jest.fn(() => ({ where: updateWhere }));
  const update = jest.fn(() => ({ set: updateSet }));

  return {
    db: { select, update },
    mocks: { select, selectFrom, selectInnerJoin, selectWhere, update, updateSet, updateWhere },
  };
}

function createService(drizzle: ReturnType<typeof createDbMock>) {
  const providerFactory = {};
  const tokenEncryption = {};
  const linearToken = {};
  const jiraToken = {};
  const gatewayMemory = {};
  const autoAssignService = {};
  const contextPublisher = {};

  return new ExternalTasksService(
    drizzle as never,
    providerFactory as never,
    tokenEncryption as never,
    linearToken as never,
    jiraToken as never,
    gatewayMemory as never,
    autoAssignService as never,
    contextPublisher as never,
  );
}

function createExternalTask(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'task_1',
    providerType: 'LINEAR',
    connectionId: 'conn_1',
    externalId: 'issue_1',
    externalKey: 'ENG-1',
    externalUrl: 'https://linear.app/issue/ENG-1',
    title: 'Ship the release',
    description: null,
    status: 'TODO',
    priority: 'HIGH',
    assigneeExternalId: 'linear_user_1',
    assigneeName: 'Ada',
    assigneeAvatarUrl: null,
    dueDate: new Date('2026-07-06T12:00:00.000Z'),
    dueSoonReminderSentAt: null,
    overdueReminderSentAt: null,
    organizationId: 'org_1',
    ...overrides,
  } as never;
}

describe('ExternalTasksService reminder queries', () => {
  describe('getTasksNeedingDueSoonReminder', () => {
    it('returns due-soon tasks joined to a resolved userId', async () => {
      const drizzle = createDbMock();
      const service = createService(drizzle);
      const task = createExternalTask();
      drizzle.mocks.selectWhere.mockResolvedValue([{ task, userId: 'user_1' }]);

      const result = await service.getTasksNeedingDueSoonReminder(24);

      expect(result).toEqual([{ task, userId: 'user_1' }]);
      expect(drizzle.mocks.select).toHaveBeenCalledWith({
        task: externalTasks,
        userId: providerUserMappings.userId,
      });
      expect(drizzle.mocks.selectFrom).toHaveBeenCalledWith(externalTasks);
      expect(drizzle.mocks.selectInnerJoin).toHaveBeenCalledWith(
        providerUserMappings,
        expect.anything(),
      );
      expect(drizzle.mocks.selectWhere).toHaveBeenCalledWith(expect.anything());
    });

    it('excludes a task whose assigneeExternalId has no matching providerUserMappings row', async () => {
      const drizzle = createDbMock();
      const service = createService(drizzle);
      // Simulates what Postgres would do: the INNER JOIN drops any external_tasks
      // row that has no matching provider_user_mappings row, so the unmatched
      // task never appears in the resolved rows in the first place.
      drizzle.mocks.selectWhere.mockResolvedValue([]);

      const result = await service.getTasksNeedingDueSoonReminder(24);

      expect(result).toEqual([]);
      // Confirm we used an INNER join (not a LEFT join), which is what
      // guarantees unmatched tasks are structurally excluded by Postgres.
      expect(drizzle.mocks.selectFrom).toHaveBeenCalledWith(externalTasks);
      expect(drizzle.mocks.selectInnerJoin).toHaveBeenCalledTimes(1);
    });
  });

  describe('getTasksNeedingOverdueReminder', () => {
    it('returns overdue tasks joined to a resolved userId', async () => {
      const drizzle = createDbMock();
      const service = createService(drizzle);
      const task = createExternalTask({
        dueDate: new Date('2026-01-01T00:00:00.000Z'),
      });
      drizzle.mocks.selectWhere.mockResolvedValue([{ task, userId: 'user_2' }]);

      const result = await service.getTasksNeedingOverdueReminder();

      expect(result).toEqual([{ task, userId: 'user_2' }]);
      expect(drizzle.mocks.select).toHaveBeenCalledWith({
        task: externalTasks,
        userId: providerUserMappings.userId,
      });
      expect(drizzle.mocks.selectInnerJoin).toHaveBeenCalledWith(
        providerUserMappings,
        expect.anything(),
      );
    });

    it('excludes a task whose assigneeExternalId has no matching providerUserMappings row', async () => {
      const drizzle = createDbMock();
      const service = createService(drizzle);
      drizzle.mocks.selectWhere.mockResolvedValue([]);

      const result = await service.getTasksNeedingOverdueReminder();

      expect(result).toEqual([]);
      expect(drizzle.mocks.selectInnerJoin).toHaveBeenCalledTimes(1);
    });
  });

  describe('markDueSoonReminderSent', () => {
    it('updates dueSoonReminderSentAt for the given task id', async () => {
      const drizzle = createDbMock();
      const service = createService(drizzle);

      await service.markDueSoonReminderSent('task_1');

      expect(drizzle.mocks.update).toHaveBeenCalledWith(externalTasks);
      expect(drizzle.mocks.updateSet).toHaveBeenCalledWith({
        dueSoonReminderSentAt: expect.any(Date),
      });
      expect(drizzle.mocks.updateWhere).toHaveBeenCalledWith(expect.anything());
    });
  });

  describe('markOverdueReminderSent', () => {
    it('updates overdueReminderSentAt for the given task id', async () => {
      const drizzle = createDbMock();
      const service = createService(drizzle);

      await service.markOverdueReminderSent('task_1');

      expect(drizzle.mocks.update).toHaveBeenCalledWith(externalTasks);
      expect(drizzle.mocks.updateSet).toHaveBeenCalledWith({
        overdueReminderSentAt: expect.any(Date),
      });
      expect(drizzle.mocks.updateWhere).toHaveBeenCalledWith(expect.anything());
    });
  });
});
