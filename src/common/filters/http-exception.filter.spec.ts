import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import type { ArgumentsHost } from '@nestjs/common';
import { HttpExceptionFilter } from './http-exception.filter';

describe('HttpExceptionFilter', () => {
  let filter: HttpExceptionFilter;
  let mockResponse: {
    status: jest.Mock;
    json: jest.Mock;
    setHeader: jest.Mock;
  };
  let mockRequest: {
    url: string;
    method: string;
    headers: Record<string, string>;
  };

  beforeEach(() => {
    filter = new HttpExceptionFilter();
    mockResponse = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      setHeader: jest.fn(),
    };
    mockRequest = {
      url: '/api/test',
      method: 'GET',
      headers: {
        'x-request-id': 'req_task_123',
      },
    };
  });

  const createMockHost = (): ArgumentsHost =>
    ({
      switchToHttp: () => ({
        getResponse: () => mockResponse,
        getRequest: () => mockRequest,
      }),
    }) as never;

  it('sanitizes unexpected errors while preserving the request envelope', () => {
    filter.catch(new Error('Database password invalid'), createMockHost());

    expect(mockResponse.status).toHaveBeenCalledWith(500);
    expect(mockResponse.setHeader).toHaveBeenCalledWith('x-request-id', 'req_task_123');
    expect(mockResponse.json).toHaveBeenCalledWith({
      success: false,
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Internal server error',
      },
      requestId: 'req_task_123',
      timestamp: expect.any(String),
      path: '/api/test',
    });
  });

  it('preserves structured HttpException messages and codes', () => {
    filter.catch(
      new BadRequestException({
        code: 'LINEAR_NOT_CONNECTED',
        message: 'No Linear workspace connected',
      }),
      createMockHost(),
    );

    expect(mockResponse.status).toHaveBeenCalledWith(400);
    expect(mockResponse.json).toHaveBeenCalledWith({
      success: false,
      error: {
        code: 'LINEAR_NOT_CONNECTED',
        message: 'No Linear workspace connected',
        details: undefined,
      },
      requestId: 'req_task_123',
      timestamp: expect.any(String),
      path: '/api/test',
    });
  });

  it('preserves ServiceUnavailable messages for clients', () => {
    filter.catch(
      new ServiceUnavailableException(
        'Database is temporarily unavailable. Please try again in a moment.',
      ),
      createMockHost(),
    );

    expect(mockResponse.status).toHaveBeenCalledWith(503);
    expect(mockResponse.json).toHaveBeenCalledWith({
      success: false,
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'Database is temporarily unavailable. Please try again in a moment.',
        details: undefined,
      },
      requestId: 'req_task_123',
      timestamp: expect.any(String),
      path: '/api/test',
    });
  });

  it('sanitizes structured 5xx HttpException messages and details', () => {
    filter.catch(
      new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Validation failed',
        details: { field: ['required'] },
      }),
      createMockHost(),
    );

    expect(mockResponse.status).toHaveBeenCalledWith(400);
    expect(mockResponse.json).toHaveBeenCalledWith({
      success: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Validation failed',
        details: { field: ['required'] },
      },
      requestId: 'req_task_123',
      timestamp: expect.any(String),
      path: '/api/test',
    });

    mockResponse.status.mockClear();
    mockResponse.json.mockClear();

    filter.catch(
      new (class extends BadRequestException {
        override getStatus() {
          return 500;
        }
      })({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'relation "task_embeddings" does not exist',
        details: { table: 'task_embeddings' },
      }),
      createMockHost(),
    );

    expect(mockResponse.status).toHaveBeenCalledWith(500);
    expect(mockResponse.json).toHaveBeenCalledWith({
      success: false,
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Internal server error',
        details: undefined,
      },
      requestId: 'req_task_123',
      timestamp: expect.any(String),
      path: '/api/test',
    });
  });
});
