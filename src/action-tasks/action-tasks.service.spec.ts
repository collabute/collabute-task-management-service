import { AssigneeResolverService } from '../suggestions/assignee-resolver.service';
import { ActionTasksService, type CreateActionTaskInput } from './action-tasks.service';

const input: CreateActionTaskInput = {
  actionId: 'act_1',
  meetingId: 'meeting_1',
  title: 'Fix the post-login redirect',
  description: 'Sara, can you own the redirect fix?',
  providerType: 'LINEAR',
  assigneeExternalId: 'lin_user_sara',
  sourceSegmentId: 'seg_10',
  sourceStartTime: 1722,
};

const created = {
  externalId: 'lin_abc',
  externalKey: 'COL-184',
  externalUrl: 'https://linear.app/acme/issue/COL-184',
};

function setup(options: { existing?: Record<string, unknown>; defaultProjectId?: string | null }) {
  const limit = jest.fn().mockResolvedValue(options.existing ? [options.existing] : []);
  const drizzle = {
    db: {
      select: jest.fn(() => ({ from: jest.fn(() => ({ where: jest.fn(() => ({ limit })) })) })),
    },
  };
  const provider = { createTask: jest.fn().mockResolvedValue(created) };
  const connection = {
    id: 'conn_1',
    providerType: 'LINEAR',
    defaultProjectId: 'defaultProjectId' in options ? options.defaultProjectId : 'team_eng',
  };
  const externalTasks = {
    getProviderForSuggestion: jest.fn().mockResolvedValue({ provider, connection }),
    cacheProviderTask: jest.fn().mockResolvedValue({ id: 'ext_1', ...created }),
  };
  const taskDestination = { resolveExecutionProvider: jest.fn().mockResolvedValue('LINEAR') };
  const roster = [
    { linearUserId: 'lin_sara', displayName: 'Sara Chen' },
    { linearUserId: 'lin_maya_r', displayName: 'Maya Ross' },
    { linearUserId: 'lin_maya_p', displayName: 'Maya Patel' },
  ];
  const rosterLoader = { loadDefaultTeamRoster: jest.fn().mockResolvedValue(roster) };
  const service = new ActionTasksService(
    drizzle as never,
    externalTasks as never,
    taskDestination as never,
    new AssigneeResolverService(),
    rosterLoader as never,
  );
  return { service, provider, connection, externalTasks, limit, rosterLoader };
}

describe('ActionTasksService', () => {
  it('files the ticket and records the meeting moment on it', async () => {
    const { service, provider, connection, externalTasks } = setup({});

    await expect(service.create('org_1', input)).resolves.toEqual({
      success: true,
      internalTaskId: 'ext_1',
      externalTaskId: 'lin_abc',
      externalTaskKey: 'COL-184',
      externalTaskUrl: 'https://linear.app/acme/issue/COL-184',
    });
    expect(provider.createTask).toHaveBeenCalledWith({
      title: 'Fix the post-login redirect',
      description: 'Sara, can you own the redirect fix?',
      assigneeExternalId: 'lin_user_sara',
      dueDate: undefined,
      projectId: 'team_eng',
    });
    expect(externalTasks.cacheProviderTask).toHaveBeenCalledWith('org_1', connection, created, {
      meetingId: 'meeting_1',
      actionId: 'act_1',
      segmentId: 'seg_10',
      startTime: 1722,
    });
  });

  it('returns the ticket already filed for the action instead of a duplicate', async () => {
    const { service, provider } = setup({ existing: { id: 'ext_1', ...created } });

    await expect(service.create('org_1', input)).resolves.toMatchObject({
      success: true,
      internalTaskId: 'ext_1',
      externalTaskKey: 'COL-184',
    });
    expect(provider.createTask).not.toHaveBeenCalled();
  });

  it('explains a missing default team instead of calling the provider', async () => {
    const { service, provider } = setup({ defaultProjectId: null });

    await expect(service.create('org_1', input)).resolves.toEqual({
      success: false,
      error: 'No default team is set for LINEAR. Choose one in Settings.',
    });
    expect(provider.createTask).not.toHaveBeenCalled();
  });

  it('returns the winning ticket when a concurrent dispatch filed one first', async () => {
    const { service, externalTasks, limit } = setup({});
    externalTasks.cacheProviderTask.mockRejectedValue(
      new Error('duplicate key value violates unique constraint'),
    );
    limit
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 'ext_first', externalId: 'lin_first', externalKey: 'COL-183', externalUrl: 'u' },
      ]);

    await expect(service.create('org_1', input)).resolves.toMatchObject({
      success: true,
      internalTaskId: 'ext_first',
      externalTaskKey: 'COL-183',
    });
  });

  it('still reports a filed ticket when caching it fails', async () => {
    const { service, externalTasks } = setup({});
    externalTasks.cacheProviderTask.mockRejectedValue(new Error('connection reset'));

    await expect(service.create('org_1', input)).resolves.toEqual({
      success: true,
      externalTaskId: 'lin_abc',
      externalTaskKey: 'COL-184',
      externalTaskUrl: 'https://linear.app/acme/issue/COL-184',
    });
  });

  describe('assignee by name', () => {
    const named = { ...input, assigneeExternalId: undefined };

    it('assigns the teammate a spoken first name points to', async () => {
      const { service, provider } = setup({});
      await service.create('org_1', { ...named, assigneeName: 'Sara' });
      expect(provider.createTask).toHaveBeenCalledWith(
        expect.objectContaining({ assigneeExternalId: 'lin_sara' }),
      );
    });

    it('files unassigned rather than guess between two people', async () => {
      const { service, provider } = setup({});
      await service.create('org_1', { ...named, assigneeName: 'Maya' });
      expect(provider.createTask).toHaveBeenCalledWith(
        expect.objectContaining({ assigneeExternalId: undefined }),
      );
    });

    it('never uses a fuzzy match', async () => {
      const { service, provider } = setup({});
      await service.create('org_1', { ...named, assigneeName: 'Sarah Chan' });
      expect(provider.createTask).toHaveBeenCalledWith(
        expect.objectContaining({ assigneeExternalId: undefined }),
      );
    });

    it('prefers an id the action already carries', async () => {
      const { service, provider, rosterLoader } = setup({});
      await service.create('org_1', { ...input, assigneeName: 'Maya' });
      expect(provider.createTask).toHaveBeenCalledWith(
        expect.objectContaining({ assigneeExternalId: 'lin_user_sara' }),
      );
      expect(rosterLoader.loadDefaultTeamRoster).not.toHaveBeenCalled();
    });

    it('still files the ticket when the roster cannot load', async () => {
      const { service, provider, rosterLoader } = setup({});
      rosterLoader.loadDefaultTeamRoster.mockRejectedValue(new Error('Linear is not connected'));
      await expect(
        service.create('org_1', { ...named, assigneeName: 'Sara' }),
      ).resolves.toMatchObject({
        success: true,
      });
      expect(provider.createTask).toHaveBeenCalled();
    });
  });
});
