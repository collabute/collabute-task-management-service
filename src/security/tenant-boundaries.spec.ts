import { ExternalTasksController } from '../external-tasks/external-tasks.controller';
import { TaskAiController } from '../task-ai/task-ai.controller';
import type { RequestUser } from '../common/decorators/current-user.decorator';

jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'test-id',
  init: () => () => 'test-id',
}));

const user: RequestUser = {
  id: 'user-1',
  organizationId: 'org-1',
  role: 'member',
  permissions: [],
};

describe('tenant boundary regressions', () => {
  it('scopes external task reads and provider updates to the caller organization', async () => {
    const externalTasksService = {
      getTask: jest.fn().mockResolvedValue({ id: 'task-1' }),
      updateInProvider: jest.fn().mockResolvedValue({ id: 'task-1' }),
    };
    const controller = new ExternalTasksController(
      externalTasksService as any,
      {} as any,
    );

    await controller.getTask(user, 'task-1');
    await controller.updateTask(user, 'task-1', { title: 'Updated title' } as any);

    expect(externalTasksService.getTask).toHaveBeenCalledWith('task-1', 'org-1');
    expect(externalTasksService.updateInProvider).toHaveBeenCalledWith(
      'task-1',
      'org-1',
      expect.objectContaining({ title: 'Updated title' }),
    );
  });

  it('scopes task AI insight context to the caller organization', async () => {
    const taskAiService = {
      getInsight: jest.fn().mockResolvedValue({ insight: '', suggestions: [], stale: false }),
    };
    const controller = new TaskAiController(taskAiService as any);

    await controller.getInsight(user, 'task-1', { providerType: 'LINEAR' } as any);

    expect(taskAiService.getInsight).toHaveBeenCalledWith('task-1', 'org-1');
  });
});
