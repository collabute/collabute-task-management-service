import { BadRequestException } from '@nestjs/common';
import type { RequestUser } from '../common/decorators/current-user.decorator';

jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock_cuid',
  init: () => () => 'mock_cuid',
  getConstants: () => ({}),
  isCuid: () => true,
}));

let ExternalTasksController: typeof import('./external-tasks.controller').ExternalTasksController;

const user: RequestUser = {
  id: 'user_1',
  organizationId: 'org_1',
  role: 'admin',
  permissions: [],
};

describe('ExternalTasksController listTasks', () => {
  beforeAll(async () => {
    ({ ExternalTasksController } = await import('./external-tasks.controller'));
  });

  it('rejects limits above the max cap', async () => {
    const externalTasksService = {
      listTasks: jest.fn(),
    };
    const controller = new ExternalTasksController(externalTasksService as never, {} as never);

    await expect(
      controller.listTasks(user, 'LINEAR', undefined, undefined, '201', undefined),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(externalTasksService.listTasks).not.toHaveBeenCalled();
  });

  it('normalizes the scoped backlog-risk query', async () => {
    const externalTasksService = {
      getBacklogRiskTasks: jest.fn().mockResolvedValue({
        tasks: [],
        ownerlessTotal: 0,
        staleTotal: 0,
      }),
    };
    const controller = new ExternalTasksController(externalTasksService as never, {} as never);

    await controller.getBacklogRiskTasks(
      user,
      'LINEAR',
      'project_1',
      undefined,
      '30',
      '25',
      '0',
      'true',
    );

    expect(externalTasksService.getBacklogRiskTasks).toHaveBeenCalledWith('org_1', {
      providerType: 'LINEAR',
      projectId: 'project_1',
      projectName: undefined,
      staleDays: 30,
      limit: 25,
      offset: 0,
      missingDueDate: true,
    });
  });
});
