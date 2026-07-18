jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock_cuid',
  init: () => () => 'mock_cuid',
  getConstants: () => ({}),
  isCuid: () => true,
}));

import { ExternalTasksService } from './external-tasks.service';
import { externalTasks } from '../database/schema';
import type { NormalizedTask, TaskProviderType } from '../providers/types';

/**
 * Regression spec for the COL-501 duplicate-key failure (2026-07-08):
 * syncFromProvider used check-then-insert, so a row inserted concurrently by
 * a webhook or the debounced sync between the existence check and the insert
 * blew up the whole sync with a raw
 * `duplicate key value violates unique constraint
 * "external_tasks_connection_external_id"` error. The insert must be an
 * atomic upsert on (connection_id, external_id) instead.
 */
describe('ExternalTasksService.syncFromProvider race safety', () => {
  const organizationId = 'org_1';
  const connection = {
    id: 'conn_1',
    organizationId,
    providerType: 'LINEAR' as TaskProviderType,
    syncEnabled: true,
    lastFullSyncAt: new Date('2026-07-08T07:00:00.000Z'),
  };

  const normalizedTask: NormalizedTask = {
    id: '',
    externalId: 'linear-issue-uuid-501',
    externalKey: 'COL-501',
    externalUrl: 'https://linear.app/collabute/issue/COL-501',
    title: 'Race me',
    description: null,
    status: 'TODO',
    priority: 'NONE',
    assigneeUserId: null,
    assigneeExternalId: null,
    assigneeName: null,
    assigneeAvatarUrl: null,
    reporterExternalId: null,
    dueDate: null,
    projectId: undefined,
    projectName: undefined,
    providerMetadata: { stateId: 'state_1', stateName: 'Todo' },
    externalCreatedAt: new Date('2026-07-08T07:30:00.000Z'),
    externalUpdatedAt: new Date('2026-07-08T07:30:00.000Z'),
    lastSyncedAt: new Date('2026-07-08T07:36:00.000Z'),
    syncDirection: 'inbound',
  };

  function createDbMock() {
    // The row does NOT exist at check time…
    const selectLimit = jest.fn().mockResolvedValue([]);
    const selectWhere = jest.fn(() => ({ limit: selectLimit }));
    const selectFrom = jest.fn(() => ({ where: selectWhere }));
    const select = jest.fn(() => ({ from: selectFrom }));

    // …but a concurrent writer inserts it before our INSERT lands, so a
    // plain insert rejects with the duplicate-key error. Only an upsert
    // (insert …values().onConflictDoUpdate().returning()) succeeds.
    const duplicateKeyError = Object.assign(
      new Error(
        'Failed query: insert into "external_tasks" ("id", "provider_type", "connection_id", …)',
      ),
      {
        cause: Object.assign(
          new Error(
            'duplicate key value violates unique constraint "external_tasks_connection_external_id"',
          ),
          { code: '23505' },
        ),
      },
    );
    const plainInsertReturning = jest.fn().mockRejectedValue(duplicateKeyError);
    const conflictReturning = jest
      .fn()
      .mockResolvedValue([
        { id: 'task_row_1', externalKey: 'COL-501', title: 'Race me', description: null, status: 'TODO', priority: 'NONE' },
      ]);
    const onConflictDoUpdate = jest.fn(() => ({ returning: conflictReturning }));
    const insertValues = jest.fn(() => ({
      returning: plainInsertReturning,
      onConflictDoUpdate,
    }));
    const insert = jest.fn(() => ({ values: insertValues }));

    const updateWhere = jest.fn().mockResolvedValue(undefined);
    const updateSet = jest.fn(() => ({ where: updateWhere }));
    const update = jest.fn(() => ({ set: updateSet }));

    return {
      db: { select, insert, update },
      mocks: { insert, insertValues, onConflictDoUpdate, updateSet },
    };
  }

  function createService(db: unknown) {
    const contextPublisher = { publishBlockerSignal: jest.fn().mockResolvedValue(undefined) };
    const service = new ExternalTasksService(
      { db } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      contextPublisher as never,
    );

    jest.spyOn(service, 'getConnection').mockResolvedValue(connection as never);
    jest
      .spyOn(
        service as unknown as { runLinearOperationWithTokenPolicy: () => Promise<NormalizedTask[]> },
        'runLinearOperationWithTokenPolicy',
      )
      .mockResolvedValue([normalizedTask]);

    return service;
  }

  it('survives a concurrent insert of the same external task without recording an error', async () => {
    const { db, mocks } = createDbMock();
    const service = createService(db);

    const result = await service.syncFromProvider(organizationId, 'LINEAR' as TaskProviderType);

    expect(result.errors).toEqual([]);
    expect(result.created).toBe(1);

    // Sync completed cleanly → success recorded (lastSyncError cleared)
    const updateCalls = mocks.updateSet.mock.calls as unknown as [
      Record<string, unknown>,
    ][];
    const successUpdate = updateCalls.find(
      ([values]) => 'lastSyncError' in values,
    );
    expect(successUpdate?.[0]).toMatchObject({ lastSyncError: null });
  });

  it('records a sanitized error (no SQL) when the write fails outright', async () => {
    const { db, mocks } = createDbMock();
    // Even the upsert fails — e.g. a genuine constraint violation.
    const persistentError = Object.assign(
      new Error('Failed query: insert into "external_tasks" ("id", "provider_type", …)'),
      {
        cause: Object.assign(
          new Error(
            'duplicate key value violates unique constraint "external_tasks_connection_external_id"',
          ),
          { code: '23505' },
        ),
      },
    );
    mocks.onConflictDoUpdate.mockImplementation(() => ({
      returning: jest.fn().mockRejectedValue(persistentError),
    }));
    const service = createService(db);

    const result = await service.syncFromProvider(organizationId, 'LINEAR' as TaskProviderType);

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toBe('Task COL-501: duplicate entry (concurrent write)');
    expect(result.errors[0]).not.toContain('insert into');

    // recordSyncFailure persisted the sanitized summary — this is what the
    // desktop settings dialog renders verbatim.
    const updateCalls = mocks.updateSet.mock.calls as unknown as [
      Record<string, unknown>,
    ][];
    const failureUpdate = updateCalls.find(
      ([values]) => typeof values.lastSyncError === 'string',
    );
    expect(failureUpdate?.[0].lastSyncError).toBe(
      'Sync completed with 1 error(s): Task COL-501: duplicate entry (concurrent write)',
    );
  });

  it('upserts on the (connectionId, externalId) unique constraint', async () => {
    const { db, mocks } = createDbMock();
    const service = createService(db);

    await service.syncFromProvider(organizationId, 'LINEAR' as TaskProviderType);

    expect(mocks.onConflictDoUpdate).toHaveBeenCalledTimes(1);
    const [conflictConfig] = mocks.onConflictDoUpdate.mock.calls[0] as unknown as [
      { target: unknown[]; set: Record<string, unknown> },
    ];
    expect(conflictConfig.target).toEqual([
      externalTasks.connectionId,
      externalTasks.externalId,
    ]);
    // The conflict update must refresh provider fields, not leave the row stale
    expect(conflictConfig.set).toMatchObject({
      title: 'Race me',
      status: 'TODO',
    });
  });
});
