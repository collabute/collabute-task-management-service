jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock_cuid',
  init: () => () => 'mock_cuid',
  getConstants: () => ({}),
  isCuid: () => true,
}));

import { ExternalTasksService } from './external-tasks.service';

describe('ExternalTasksService dashboard list query', () => {
  it('returns page rows and the total from one database query', async () => {
    const task = {
      id: 'task-1',
      organizationId: 'org-1',
      title: 'Ship faster pages',
      externalUpdatedAt: new Date('2026-07-23T12:00:00.000Z'),
    };
    const offset = jest.fn().mockResolvedValue([{ ...task, totalCount: 3 }]);
    const limit = jest.fn(() => ({ offset }));
    const orderBy = jest.fn(() => ({ limit }));
    const where = jest.fn(() => ({ orderBy }));
    const from = jest.fn(() => ({ where }));
    const select = jest.fn(() => ({ from }));
    const drizzle = { db: { select } };
    const service = new ExternalTasksService(
      drizzle as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const result = await service.listTasks('org-1', { limit: 50, offset: 0 });

    expect(result).toEqual({ tasks: [task], total: 3 });
    expect(select).toHaveBeenCalledTimes(1);
  });
});
