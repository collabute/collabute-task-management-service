jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock_cuid',
  init: () => () => 'mock_cuid',
  getConstants: () => ({}),
  isCuid: () => true,
}));

import { WebhookService } from './webhook.service';
import { externalTasks } from '../database/schema';

/**
 * Webhook issue-created handlers run in the web process while Inngest syncs
 * run elsewhere — both write to external_tasks. The webhook insert must be an
 * atomic upsert on (connection_id, external_id) so losing the race against a
 * sync doesn't throw a duplicate-key error (which would fail webhook
 * processing entirely).
 */
describe('WebhookService issue-created upserts', () => {
  const connection = {
    id: 'conn_1',
    organizationId: 'org_1',
    providerType: 'LINEAR',
  };

  function createDbMock() {
    const duplicateKeyError = Object.assign(
      new Error('Failed query: insert into "external_tasks" (…)'),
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
    const conflictReturning = jest.fn().mockResolvedValue([
      {
        id: 'task_row_1',
        externalKey: 'COL-501',
        title: 'Race me',
        description: null,
        status: 'TODO',
        priority: 'NONE',
      },
    ]);
    const onConflictDoUpdate = jest.fn(() => ({ returning: conflictReturning }));
    const insertValues = jest.fn(() => ({
      returning: plainInsertReturning,
      onConflictDoUpdate,
    }));
    const insert = jest.fn(() => ({ values: insertValues }));

    return { db: { insert }, mocks: { insert, insertValues, onConflictDoUpdate } };
  }

  function createService(db: unknown) {
    const externalTasksService = {
      // The row does not exist at check time — the conflict happens later.
      getTaskByExternalId: jest.fn().mockResolvedValue(null),
    };
    const contextPublisher = {
      publishBlockerSignal: jest.fn().mockResolvedValue(undefined),
    };
    const inboxClient = { createNotification: jest.fn().mockResolvedValue(undefined) };

    return new WebhookService(
      { db } as never,
      externalTasksService as never,
      {} as never,
      { get: jest.fn() } as never,
      inboxClient as never,
      contextPublisher as never,
    );
  }

  it('Linear issue-created survives losing the insert race (upsert, no throw)', async () => {
    const { db, mocks } = createDbMock();
    const service = createService(db);

    const issueData = {
      id: 'linear-issue-uuid-501',
      identifier: 'COL-501',
      url: 'https://linear.app/collabute/issue/COL-501',
      title: 'Race me',
      stateId: 'state_1',
      priority: 0,
      createdAt: '2026-07-08T07:30:00.000Z',
      updatedAt: '2026-07-08T07:30:00.000Z',
    };

    await expect(
      (
        service as unknown as {
          handleIssueCreated: (c: unknown, d: unknown) => Promise<void>;
        }
      ).handleIssueCreated(connection, issueData),
    ).resolves.toBeUndefined();

    expect(mocks.onConflictDoUpdate).toHaveBeenCalledTimes(1);
    const [config] = mocks.onConflictDoUpdate.mock.calls[0] as unknown as [
      { target: unknown[] },
    ];
    expect(config.target).toEqual([
      externalTasks.connectionId,
      externalTasks.externalId,
    ]);
  });

  it('Jira issue-created survives losing the insert race (upsert, no throw)', async () => {
    const { db, mocks } = createDbMock();
    const service = createService(db);

    const issue = {
      id: '10501',
      key: 'COL-501',
      self: 'https://example.atlassian.net/rest/api/2/issue/10501',
      fields: {
        summary: 'Race me',
        description: null,
        status: { name: 'To Do', statusCategory: { key: 'new' } },
        priority: { name: 'Medium' },
        assignee: null,
        duedate: null,
        created: '2026-07-08T07:30:00.000Z',
        updated: '2026-07-08T07:30:00.000Z',
      },
    };

    jest
      .spyOn(
        service as unknown as { buildJiraIssueUrl: () => Promise<string> },
        'buildJiraIssueUrl',
      )
      .mockResolvedValue('https://example.atlassian.net/browse/COL-501');

    await expect(
      (
        service as unknown as {
          handleJiraIssueCreated: (c: unknown, i: unknown) => Promise<void>;
        }
      ).handleJiraIssueCreated(connection, issue),
    ).resolves.toBeUndefined();

    expect(mocks.onConflictDoUpdate).toHaveBeenCalledTimes(1);
    const [config] = mocks.onConflictDoUpdate.mock.calls[0] as unknown as [
      { target: unknown[] },
    ];
    expect(config.target).toEqual([
      externalTasks.connectionId,
      externalTasks.externalId,
    ]);
  });
});
