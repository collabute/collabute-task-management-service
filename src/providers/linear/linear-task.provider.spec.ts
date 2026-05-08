import { BadRequestException } from '@nestjs/common';
import { LinearTaskProvider } from './linear-task.provider';

describe('LinearTaskProvider', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('maps Linear argument validation errors to a structured 400 with sanitized variables', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        errors: [{ message: 'Argument Validation Error' }],
      }),
    });
    global.fetch = fetchMock as never;

    const provider = new LinearTaskProvider();
    await provider.initialize({
      organizationId: 'org_123',
      connectionId: 'conn_123',
      accessToken: 'lin_api_test_secret',
    });

    let caught: unknown;
    try {
      await provider.createTask({
        projectId: 'team_123',
        title: 'Fix production issue',
        description: 'Sensitive description should not be logged in full',
        priority: 'HIGH',
        dueDate: new Date('2026-04-29T12:00:00.000Z'),
        assigneeExternalId: 'user_123',
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BadRequestException);
    const exception = caught as BadRequestException;
    expect(exception.getStatus()).toBe(400);
    expect(exception.getResponse()).toEqual({
      code: 'LINEAR_API_ARGUMENT_VALIDATION_FAILED',
      message: 'Linear rejected the request: Argument Validation Error',
      details: {
        operation: 'issueCreate',
        linearErrors: ['Argument Validation Error'],
        variables: {
          input: {
            teamId: 'team_123',
            hasTitle: true,
            titleLength: 20,
            hasDescription: true,
            priority: 2,
            dueDate: '2026-04-29T12:00:00.000Z',
            hasAssigneeId: true,
          },
        },
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
