import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { TRANSIENT_DB_USER_MESSAGE } from '../utils/db-transient-retry';

interface ErrorResponse {
  success: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
  requestId: string;
  timestamp: string;
  path: string;
}

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<Request>();
    const response = ctx.getResponse<Response>();
    const requestId = this.getRequestId(request);

    response.setHeader('x-request-id', requestId);

    const status =
      exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
    const error = this.getErrorObject(exception, status);
    const logMessage = exception instanceof Error ? exception.message : error.message;

    if (status >= 500) {
      this.logger.error(
        `${request.method} ${request.url} [${requestId}] - ${status} ${logMessage}`,
        exception instanceof Error ? exception.stack : undefined,
      );
    } else {
      this.logger.warn(`${request.method} ${request.url} [${requestId}] - ${status} ${error.message}`);
    }

    const payload: ErrorResponse = {
      success: false,
      error,
      requestId,
      timestamp: new Date().toISOString(),
      path: request.url,
    };

    response.status(status).json(payload);
  }

  private getRequestId(request: Request): string {
    const incoming = request.headers['x-request-id'];
    return typeof incoming === 'string' && incoming.trim().length > 0 ? incoming : randomUUID();
  }

  private getErrorObject(exception: unknown, status: number): ErrorResponse['error'] {
    if (exception instanceof HttpException) {
      const exceptionResponse = exception.getResponse();

      if (typeof exceptionResponse === 'object' && exceptionResponse !== null) {
        const response = exceptionResponse as Record<string, unknown>;
        const nestedError =
          response.error && typeof response.error === 'object'
            ? (response.error as Record<string, unknown>)
            : null;

        const message =
          typeof response.message === 'string'
            ? response.message
            : typeof nestedError?.message === 'string'
              ? nestedError.message
              : exception.message;

        return {
          code:
            (typeof response.code === 'string'
              ? response.code
              : typeof nestedError?.code === 'string'
                ? nestedError.code
                : this.getErrorCode(status)) || this.getErrorCode(status),
          message: this.sanitizeMessage(status, message || exception.message),
          details:
            status >= HttpStatus.INTERNAL_SERVER_ERROR
              ? undefined
              : response.details ??
                (nestedError && 'details' in nestedError ? nestedError.details : undefined),
        };
      }

      return {
        code: this.getErrorCode(status),
        message: this.sanitizeMessage(status, exception.message),
      };
    }

    if (exception instanceof Error) {
      return {
        code: this.getErrorCode(status),
        message: this.sanitizeMessage(status, exception.message),
      };
    }

    return {
      code: this.getErrorCode(status),
      message: 'Internal server error',
    };
  }

  private sanitizeMessage(status: number, message: string): string {
    if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      // Allowlist only the known friendly transient-DB 503 message; all other
      // 5xx messages (incl. raw 502/503/504 exception text) are sanitized.
      if (
        status === HttpStatus.SERVICE_UNAVAILABLE &&
        message === TRANSIENT_DB_USER_MESSAGE
      ) {
        return message;
      }

      return 'Internal server error';
    }

    return message;
  }

  private getErrorCode(status: number): string {
    const codes: Record<number, string> = {
      400: 'BAD_REQUEST',
      401: 'UNAUTHORIZED',
      403: 'FORBIDDEN',
      404: 'NOT_FOUND',
      409: 'CONFLICT',
      429: 'TOO_MANY_REQUESTS',
      500: 'INTERNAL_SERVER_ERROR',
      502: 'BAD_GATEWAY',
      503: 'SERVICE_UNAVAILABLE',
      504: 'GATEWAY_TIMEOUT',
    };

    return codes[status] ?? 'UNKNOWN_ERROR';
  }
}
