import { BadRequestException } from '@nestjs/common';
import { ExternalTasksController } from '../external-tasks/external-tasks.controller';
import { SuggestionsController } from '../suggestions/suggestions.controller';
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

  it('ignores client-provided userId when approving and rejecting suggestions', async () => {
    const executorService = {
      approve: jest.fn().mockResolvedValue({ success: true }),
      reject: jest.fn().mockResolvedValue(undefined),
    };
    const controller = new SuggestionsController(
      {} as any,
      {} as any,
      executorService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    await controller.approve('suggestion-1', user, { userId: 'attacker-user' } as any);
    await controller.reject('suggestion-1', user, {
      userId: 'attacker-user',
      reason: 'not useful',
    } as any);

    expect(executorService.approve).toHaveBeenCalledWith({
      suggestionId: 'suggestion-1',
      userId: 'user-1',
      organizationId: 'org-1',
      modifications: undefined,
    });
    expect(executorService.reject).toHaveBeenCalledWith({
      suggestionId: 'suggestion-1',
      userId: 'user-1',
      organizationId: 'org-1',
      reason: 'not useful',
    });
  });

  it('requires organization context before modifying suggestions', async () => {
    const modifierService = {
      modify: jest.fn(),
    };
    const controller = new SuggestionsController(
      {} as any,
      {} as any,
      {} as any,
      modifierService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    await expect(
      controller.modify('suggestion-1', { ...user, organizationId: '' }, { prompt: 'change it' }),
    ).rejects.toThrow(BadRequestException);
    expect(modifierService.modify).not.toHaveBeenCalled();
  });
});
