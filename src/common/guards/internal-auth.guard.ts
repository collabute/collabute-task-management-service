import { createHmac, timingSafeEqual } from 'crypto';
import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import type { RequestUser } from '../decorators/current-user.decorator';

const INTERNAL_CONTEXT_HEADER = 'x-collabute-internal-context';
const MAX_CLOCK_SKEW_MS = 5_000;

interface SignedInternalContext {
  version?: number;
  audience?: string;
  method?: string;
  path?: string;
  jti?: string;
  userId?: string;
  organizationId?: string;
  userRole?: string;
  userPermissions?: string;
  iat?: number;
  exp?: number;
}

/**
 * Guard for internal service-to-service authentication.
 * Expects API Gateway to pass user context in headers:
 * - x-user-id: User ID (required)
 * - x-organization-id: Organization ID (required)
 * - x-user-role: User role in organization (optional, defaults to 'member')
 * - x-user-permissions: Comma-separated list of permissions (optional)
 */
@Injectable()
export class InternalAuthGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();

    const signedContext = this.verifySignedContext(
      request.headers[INTERNAL_CONTEXT_HEADER] as string | undefined,
    );
    this.validateRequestBinding(signedContext, request);

    const userId = signedContext.userId;
    const organizationId = signedContext.organizationId;
    const userRole = signedContext.userRole ?? 'member';
    const permissionsHeader = signedContext.userPermissions;
    const permissions = permissionsHeader ? permissionsHeader.split(',') : [];

    if (!userId || !organizationId) {
      throw new UnauthorizedException('Missing authentication headers');
    }

    // Attach user to request
    const user: RequestUser = {
      id: userId,
      organizationId,
      role: userRole,
      permissions,
    };
    (request as Request & { user: RequestUser }).user = user;

    return true;
  }

  private verifySignedContext(header: string | undefined): SignedInternalContext {
    const secret = process.env.INTERNAL_SERVICE_KEY;
    if (!secret) {
      throw new UnauthorizedException('Internal service authentication is not configured');
    }
    if (!header) {
      throw new UnauthorizedException('Missing signed internal context');
    }

    const [encodedPayload, signature] = header.split('.');
    if (!encodedPayload || !signature) {
      throw new UnauthorizedException('Invalid signed internal context');
    }

    const expected = createHmac('sha256', secret).update(encodedPayload).digest('base64url');
    const providedBuffer = Buffer.from(signature);
    const expectedBuffer = Buffer.from(expected);
    if (
      providedBuffer.length !== expectedBuffer.length ||
      !timingSafeEqual(providedBuffer, expectedBuffer)
    ) {
      throw new UnauthorizedException('Invalid signed internal context signature');
    }

    let payload: SignedInternalContext;
    try {
      payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    } catch {
      throw new UnauthorizedException('Invalid signed internal context payload');
    }

    const now = Date.now();
    if (
      typeof payload.iat !== 'number' ||
      typeof payload.exp !== 'number' ||
      payload.iat > now + MAX_CLOCK_SKEW_MS ||
      payload.exp < now - MAX_CLOCK_SKEW_MS
    ) {
      throw new UnauthorizedException('Expired signed internal context');
    }

    return payload;
  }

  private validateRequestBinding(payload: SignedInternalContext, request: Request): void {
    if (payload.version === undefined) return;

    const normalizedPath = ((request.originalUrl || request.url || '/').split('?')[0] || '/')
      .replace(/^\/api/, '')
      .replace(/\/{2,}/g, '/');
    if (
      payload.version !== 2 ||
      payload.audience !== 'task' ||
      payload.method !== request.method?.toUpperCase() ||
      payload.path !== normalizedPath ||
      !payload.jti
    ) {
      throw new UnauthorizedException('Invalid signed internal context binding');
    }
  }
}
