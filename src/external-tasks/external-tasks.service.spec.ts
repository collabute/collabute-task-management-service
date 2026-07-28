jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock_cuid',
  init: () => () => 'mock_cuid',
  getConstants: () => ({}),
  isCuid: () => true,
}));

// Wrap (not replace) the real `gte`/`lt` operators so tests can observe the
// exact Date bounds the service computes, without touching their real
// behavior (only `this.drizzle.db` itself is mocked elsewhere in this file).
jest.mock('drizzle-orm', () => {
  const actual = jest.requireActual('drizzle-orm');
  return {
    ...actual,
    gte: jest.fn(actual.gte),
    lt: jest.fn(actual.lt),
  };
});

import {
  disconnectedExternalTaskSyncStatus,
  mapConnectionToExternalTaskSyncStatus,
  type ExternalTaskSyncStatus,
} from './external-task-sync-status.util';
import { ExternalTasksService } from './external-tasks.service';
import { externalTasks, providerUserMappings, taskProviderConnections } from '../database/schema';
import * as drizzleOrm from 'drizzle-orm';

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
    const status: ExternalTaskSyncStatus = mapConnectionToExternalTaskSyncStatus(mockConnection);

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
  const selectLimit = jest.fn();
  const selectOrderBy = jest.fn(() => ({ limit: selectLimit }));
  const selectWhere = jest.fn(() => ({ orderBy: selectOrderBy }));
  const selectInnerJoin = jest.fn(() => ({ where: selectWhere }));
  const selectFrom = jest.fn(() => ({ innerJoin: selectInnerJoin }));
  const selectDistinctOn = jest.fn(() => ({ from: selectFrom }));

  const updateWhere = jest.fn().mockResolvedValue(undefined);
  const updateSet = jest.fn(() => ({ where: updateWhere }));
  const update = jest.fn(() => ({ set: updateSet }));

  return {
    db: { selectDistinctOn, update },
    mocks: {
      selectDistinctOn,
      selectFrom,
      selectInnerJoin,
      selectWhere,
      selectOrderBy,
      selectLimit,
      update,
      updateSet,
      updateWhere,
    },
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

describe('ExternalTasksService writable task resolution', () => {
  it('resolves an exact provider key only through the active organization connection', async () => {
    const task = createExternalTask({
      id: 'active-task-row',
      externalKey: 'COL-547',
      connectionId: 'active-linear-connection',
    });
    const selectLimit = jest.fn().mockResolvedValue([{ task }]);
    const selectOrderBy = jest.fn(() => ({ limit: selectLimit }));
    const selectWhere = jest.fn(() => ({ orderBy: selectOrderBy }));
    const selectInnerJoin = jest.fn(() => ({ where: selectWhere }));
    const selectFrom = jest.fn(() => ({ innerJoin: selectInnerJoin }));
    const select = jest.fn(() => ({ from: selectFrom }));
    const drizzle = {
      db: { select },
      mocks: {
        select,
        selectFrom,
        selectInnerJoin,
        selectWhere,
        selectOrderBy,
        selectLimit,
      },
    };
    const service = createService(drizzle as never);

    await expect(
      service.getTaskByIdentifier('org_1', 'col-547', 'LINEAR' as never),
    ).resolves.toEqual(task);
    expect(selectFrom).toHaveBeenCalledWith(externalTasks);
    expect(selectInnerJoin).toHaveBeenCalledWith(taskProviderConnections, expect.anything());
    expect(selectLimit).toHaveBeenCalledWith(1);
  });
});

describe('ExternalTasksService reminder queries', () => {
  describe('getTasksNeedingDueSoonReminder', () => {
    it('returns due-soon tasks joined to a resolved userId', async () => {
      const drizzle = createDbMock();
      const service = createService(drizzle);
      const task = createExternalTask();
      drizzle.mocks.selectLimit.mockResolvedValue([{ task, userId: 'user_1' }]);

      const result = await service.getTasksNeedingDueSoonReminder(24);

      expect(result).toEqual([{ task, userId: 'user_1' }]);
      expect(drizzle.mocks.selectDistinctOn).toHaveBeenCalledWith([externalTasks.id], {
        task: externalTasks,
        userId: providerUserMappings.userId,
      });
      expect(drizzle.mocks.selectFrom).toHaveBeenCalledWith(externalTasks);
      expect(drizzle.mocks.selectInnerJoin).toHaveBeenCalledWith(
        providerUserMappings,
        expect.anything(),
      );
      expect(drizzle.mocks.selectWhere).toHaveBeenCalledWith(expect.anything());
      // Default limit (matches getOverdueTasks-style `limit ?? 20` pattern,
      // here defaulted to 50) caps the per-run result set.
      expect(drizzle.mocks.selectLimit).toHaveBeenCalledWith(50);
    });

    it('applies a caller-supplied limit', async () => {
      const drizzle = createDbMock();
      const service = createService(drizzle);
      drizzle.mocks.selectLimit.mockResolvedValue([]);

      await service.getTasksNeedingDueSoonReminder(24, 5);

      expect(drizzle.mocks.selectLimit).toHaveBeenCalledWith(5);
    });

    it('excludes a task whose assigneeExternalId has no matching providerUserMappings row', async () => {
      const drizzle = createDbMock();
      const service = createService(drizzle);
      // Simulates what Postgres would do: the INNER JOIN drops any external_tasks
      // row that has no matching provider_user_mappings row, so the unmatched
      // task never appears in the resolved rows in the first place.
      drizzle.mocks.selectLimit.mockResolvedValue([]);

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
        dueDate: new Date('2026-06-20T00:00:00.000Z'),
      });
      drizzle.mocks.selectLimit.mockResolvedValue([{ task, userId: 'user_2' }]);

      const result = await service.getTasksNeedingOverdueReminder();

      expect(result).toEqual([{ task, userId: 'user_2' }]);
      expect(drizzle.mocks.selectDistinctOn).toHaveBeenCalledWith([externalTasks.id], {
        task: externalTasks,
        userId: providerUserMappings.userId,
      });
      expect(drizzle.mocks.selectInnerJoin).toHaveBeenCalledWith(
        providerUserMappings,
        expect.anything(),
      );
      // Default limit caps the per-run result set (unbounded fan-out guard).
      expect(drizzle.mocks.selectLimit).toHaveBeenCalledWith(50);
    });

    it('applies a caller-supplied limit', async () => {
      const drizzle = createDbMock();
      const service = createService(drizzle);
      drizzle.mocks.selectLimit.mockResolvedValue([]);

      await service.getTasksNeedingOverdueReminder(5);

      expect(drizzle.mocks.selectLimit).toHaveBeenCalledWith(5);
    });

    it('excludes a task whose assigneeExternalId has no matching providerUserMappings row', async () => {
      const drizzle = createDbMock();
      const service = createService(drizzle);
      drizzle.mocks.selectLimit.mockResolvedValue([]);

      const result = await service.getTasksNeedingOverdueReminder();

      expect(result).toEqual([]);
      expect(drizzle.mocks.selectInnerJoin).toHaveBeenCalledTimes(1);
    });

    it('bounds the query to the last 30 days (excludes tasks overdue longer than that)', async () => {
      // The mocked db chain can't tell us what Postgres would actually filter,
      // so instead of asserting on the resolved rows, spy on the real
      // drizzle-orm `gte`/`lt` operators (not mocked -- only `this.drizzle.db`
      // is) to capture the actual Date bounds the service computes, and
      // confirm they express a 30-day lookback window ending at "now". This
      // is what actually guards against the backlog-blast scenario: a task
      // overdue by 31+ days must fall outside [lookbackFloor, now).
      jest.useFakeTimers().setSystemTime(new Date('2026-07-06T12:00:00.000Z'));
      const gteSpy = drizzleOrm.gte as jest.Mock;
      const ltSpy = drizzleOrm.lt as jest.Mock;
      gteSpy.mockClear();
      ltSpy.mockClear();
      try {
        const drizzle = createDbMock();
        const service = createService(drizzle);
        drizzle.mocks.selectLimit.mockResolvedValue([]);

        await service.getTasksNeedingOverdueReminder();

        const now = new Date('2026-07-06T12:00:00.000Z');
        const expectedFloor = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

        expect(ltSpy).toHaveBeenCalledWith(externalTasks.dueDate, now);
        expect(gteSpy).toHaveBeenCalledWith(externalTasks.dueDate, expectedFloor);

        // A task overdue by 31 days sits before expectedFloor -- outside the
        // window the service just asked the DB to enforce.
        const overdueBy31Days = new Date(now.getTime() - 31 * 24 * 60 * 60 * 1000);
        expect(overdueBy31Days.getTime()).toBeLessThan(expectedFloor.getTime());
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('markDueSoonRemindersSent', () => {
    it('updates dueSoonReminderSentAt for the given task ids in one batched call', async () => {
      const drizzle = createDbMock();
      const service = createService(drizzle);

      await service.markDueSoonRemindersSent(['task_1', 'task_2']);

      expect(drizzle.mocks.update).toHaveBeenCalledTimes(1);
      expect(drizzle.mocks.update).toHaveBeenCalledWith(externalTasks);
      expect(drizzle.mocks.updateSet).toHaveBeenCalledWith({
        dueSoonReminderSentAt: expect.any(Date),
      });
      expect(drizzle.mocks.updateWhere).toHaveBeenCalledWith(expect.anything());
    });

    it('skips the update entirely when there are no task ids', async () => {
      const drizzle = createDbMock();
      const service = createService(drizzle);

      await service.markDueSoonRemindersSent([]);

      expect(drizzle.mocks.update).not.toHaveBeenCalled();
    });
  });

  describe('markOverdueRemindersSent', () => {
    it('updates overdueReminderSentAt for the given task ids in one batched call', async () => {
      const drizzle = createDbMock();
      const service = createService(drizzle);

      await service.markOverdueRemindersSent(['task_1', 'task_2']);

      expect(drizzle.mocks.update).toHaveBeenCalledTimes(1);
      expect(drizzle.mocks.update).toHaveBeenCalledWith(externalTasks);
      expect(drizzle.mocks.updateSet).toHaveBeenCalledWith({
        overdueReminderSentAt: expect.any(Date),
      });
      expect(drizzle.mocks.updateWhere).toHaveBeenCalledWith(expect.anything());
    });

    it('skips the update entirely when there are no task ids', async () => {
      const drizzle = createDbMock();
      const service = createService(drizzle);

      await service.markOverdueRemindersSent([]);

      expect(drizzle.mocks.update).not.toHaveBeenCalled();
    });
  });
});
