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
            hasStateId: false,
          },
        },
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends Linear workflow stateId when updating a normalized status', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: {
            issue: {
              team: {
                states: {
                  nodes: [
                    { id: 'state_todo', name: 'Todo', type: 'unstarted' },
                    { id: 'state_started', name: 'In Progress', type: 'started' },
                    { id: 'state_done', name: 'Done', type: 'completed' },
                  ],
                },
              },
            },
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: {
            issueUpdate: {
              success: true,
              issue: {
                id: 'issue_123',
                identifier: 'COL-485',
                title: 'Fix status saving',
                description: null,
                url: 'https://linear.app/collabute/issue/COL-485',
                priority: 0,
                state: { id: 'state_done', name: 'Done' },
                dueDate: null,
                createdAt: '2026-05-15T10:00:00.000Z',
                updatedAt: '2026-05-15T10:01:00.000Z',
              },
            },
          },
        }),
      });
    global.fetch = fetchMock as never;

    const provider = new LinearTaskProvider();
    await provider.initialize({
      organizationId: 'org_123',
      connectionId: 'conn_123',
      accessToken: 'lin_api_test_secret',
    });

    const task = await provider.updateTask('issue_123', { status: 'DONE' });

    expect(task.status).toBe('DONE');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const updateRequest = fetchMock.mock.calls[1]?.[1] as RequestInit;
    const updateBody = JSON.parse(updateRequest.body as string) as {
      variables: { input: Record<string, unknown> };
    };

    expect(updateBody.variables.input).toEqual({ stateId: 'state_done' });
  });
});
