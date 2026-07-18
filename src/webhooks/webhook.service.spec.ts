jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock_cuid',
  init: () => () => 'mock_cuid',
  getConstants: () => ({}),
  isCuid: () => true,
}));

import { WebhookService } from './webhook.service';

function createDbMock() {
  const insertValues = jest.fn().mockResolvedValue(undefined);
  const insert = jest.fn(() => ({ values: insertValues }));

  const updateWhere = jest.fn().mockResolvedValue(undefined);
  const updateSet = jest.fn(() => ({ where: updateWhere }));
  const update = jest.fn(() => ({ set: updateSet }));

  return {
    db: { insert, update },
    mocks: { insertValues, updateSet, updateWhere },
  };
}

function createConnection(overrides: Record<string, unknown> = {}) {
  return {
    id: 'conn_1',
    organizationId: 'org_1',
    installerUserId: 'user_installer_1',
    ...overrides,
  } as never;
}

function createService(overrides: {
  drizzle?: ReturnType<typeof createDbMock>;
  externalTasksService?: { getTaskByExternalId: jest.Mock };
  inboxClient?: { isAvailable: jest.Mock; createAndEmitNotification: jest.Mock };
} = {}) {
  const drizzle = overrides.drizzle ?? createDbMock();
  const externalTasksService =
    overrides.externalTasksService ?? { getTaskByExternalId: jest.fn() };
  const inngestService = {};
  const configService = { get: jest.fn() };
  const inboxClient =
    overrides.inboxClient ??
    {
      isAvailable: jest.fn().mockReturnValue(true),
      createAndEmitNotification: jest.fn().mockResolvedValue(null),
    };
  const contextPublisher = {};

  const service = new WebhookService(
    drizzle as never,
    externalTasksService as never,
    inngestService as never,
    configService as never,
    inboxClient as never,
    contextPublisher as never,
  );

  return { service, drizzle, externalTasksService, inboxClient };
}

const cachedTask = {
  id: 'task_1',
  externalId: 'issue_1',
  externalKey: 'ENG-1',
  externalUrl: 'https://linear.app/issue/ENG-1',
  title: 'Fix the bug',
};

describe('WebhookService task-commented notifications', () => {
  describe('Linear handleCommentCreated', () => {
    it('fires a TASK_COMMENTED notification when a comment is created on a cached issue', async () => {
      const externalTasksService = {
        getTaskByExternalId: jest.fn().mockResolvedValue(cachedTask),
      };
      const { service, inboxClient } = createService({ externalTasksService });
      const connection = createConnection();

      await (service as any).handleCommentCreated(connection, {
        id: 'comment_1',
        issueId: 'issue_1',
        body: 'Looks good to me',
        user: { id: 'linear_user_1', name: 'Ada' },
        createdAt: '2026-07-01T00:00:00.000Z',
        updatedAt: '2026-07-01T00:00:00.000Z',
      });

      expect(inboxClient.createAndEmitNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user_installer_1',
          organizationId: 'org_1',
          category: 'TICKET_UPDATE',
          type: 'TASK_COMMENTED',
          sourceType: 'EXTERNAL_TASK',
          // sourceId for EXTERNAL_TASK is always the internal row id, not the provider id.
          sourceId: cachedTask.id,
          actionUrl: cachedTask.externalUrl,
        }),
      );
    });

    it('does not fire a notification when the connection has no installerUserId', async () => {
      const externalTasksService = {
        getTaskByExternalId: jest.fn().mockResolvedValue(cachedTask),
      };
      const { service, inboxClient } = createService({ externalTasksService });
      const connection = createConnection({ installerUserId: null });

      await (service as any).handleCommentCreated(connection, {
        id: 'comment_1',
        issueId: 'issue_1',
        body: 'Looks good to me',
        user: { id: 'linear_user_1', name: 'Ada' },
        createdAt: '2026-07-01T00:00:00.000Z',
        updatedAt: '2026-07-01T00:00:00.000Z',
      });

      expect(inboxClient.createAndEmitNotification).not.toHaveBeenCalled();
    });
  });

  describe('Jira handleJiraCommentEvent', () => {
    it('fires a TASK_COMMENTED notification on comment_created', async () => {
      const externalTasksService = {
        getTaskByExternalId: jest.fn().mockResolvedValue(cachedTask),
      };
      const { service, inboxClient } = createService({ externalTasksService });
      const connection = createConnection();

      await (service as any).handleJiraCommentEvent(connection, {
        webhookEvent: 'comment_created',
        timestamp: 1,
        issue: { id: 'issue_1', key: 'ENG-1', self: 'https://x/issue_1', fields: {} },
        comment: {
          id: 'comment_1',
          body: 'Looks good to me',
          author: { accountId: 'jira_user_1', displayName: 'Ada' },
          created: '2026-07-01T00:00:00.000Z',
          updated: '2026-07-01T00:00:00.000Z',
        },
      });

      expect(inboxClient.createAndEmitNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user_installer_1',
          organizationId: 'org_1',
          category: 'TICKET_UPDATE',
          type: 'TASK_COMMENTED',
          sourceType: 'EXTERNAL_TASK',
          // sourceId for EXTERNAL_TASK is always the internal row id, not the provider id.
          sourceId: cachedTask.id,
          actionUrl: cachedTask.externalUrl,
        }),
      );
    });

    it('does not fire a notification for comment_updated', async () => {
      const externalTasksService = {
        getTaskByExternalId: jest.fn().mockResolvedValue(cachedTask),
      };
      const { service, inboxClient } = createService({ externalTasksService });
      const connection = createConnection();

      await (service as any).handleJiraCommentEvent(connection, {
        webhookEvent: 'comment_updated',
        timestamp: 1,
        issue: { id: 'issue_1', key: 'ENG-1', self: 'https://x/issue_1', fields: {} },
        comment: {
          id: 'comment_1',
          body: 'Edited body',
          author: { accountId: 'jira_user_1', displayName: 'Ada' },
          created: '2026-07-01T00:00:00.000Z',
          updated: '2026-07-02T00:00:00.000Z',
        },
      });

      expect(inboxClient.createAndEmitNotification).not.toHaveBeenCalled();
    });
  });
});
