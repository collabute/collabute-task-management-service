import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { randomUUID } from 'node:crypto';
import { safeRequestPath } from '../utils/safe-request-path';

@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  private readonly logger = new Logger('HTTP');

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const ctx = context.switchToHttp();
    const request = ctx.getRequest<Request>();
    const response = ctx.getResponse<Response>();

    const requestId = this.getRequestId(request);
    request.headers['x-request-id'] = requestId;
    response.setHeader('x-request-id', requestId);

    const { method, ip } = request;
    const path = safeRequestPath(request.url);
    const userAgent = request.get('user-agent') || '';
    const startTime = Date.now();

    this.logger.debug(`→ ${method} ${path} [${requestId}] ${ip} ${userAgent}`);

    return next.handle().pipe(
      tap({
        next: () => {
          const duration = Date.now() - startTime;
          this.logger.debug(
            `← ${method} ${path} [${requestId}] ${response.statusCode} ${duration}ms`,
          );
        },
        error: (error) => {
          const duration = Date.now() - startTime;
          const statusCode = this.getErrorStatus(error);
          const logLine = `← ${method} ${path} [${requestId}] ${statusCode} ${duration}ms`;
          if (statusCode >= 500) {
            this.logger.error(logLine);
          } else {
            this.logger.warn(logLine);
          }
        },
      }),
    );
  }

  private getRequestId(request: Request): string {
    const incoming = request.headers['x-request-id'];
    return typeof incoming === 'string' && incoming.trim().length > 0 ? incoming : randomUUID();
  }

  private getErrorStatus(error: unknown): number {
    if (error instanceof HttpException) {
      return error.getStatus();
    }

    if (
      typeof error === 'object' &&
      error !== null &&
      'status' in error &&
      typeof error.status === 'number'
    ) {
      return error.status;
    }

    return 500;
  }
}
