import { createHmac } from 'crypto';
import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InternalAuthGuard } from './internal-auth.guard';

const SECRET = 'test-internal-service-key-32-bytes-minimum';

function signContext(payload: Record<string, unknown>): string {
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', SECRET).update(encodedPayload).digest('base64url');
  return `${encodedPayload}.${signature}`;
}

function createContext(headers: Record<string, string | undefined>) {
  const request = { headers };
  const context = {
    switchToHttp: () => ({
      getRequest: () => request,
    }),
    getHandler: () => ({}),
    getClass: () => ({}),
  } as ExecutionContext;

  return { context, request };
}

describe('InternalAuthGuard', () => {
  let previousSecret: string | undefined;
  let guard: InternalAuthGuard;

  beforeEach(() => {
    previousSecret = process.env.INTERNAL_SERVICE_KEY;
    process.env.INTERNAL_SERVICE_KEY = SECRET;
    guard = new InternalAuthGuard({
      getAllAndOverride: jest.fn().mockReturnValue(false),
    } as unknown as Reflector);
  });

  afterEach(() => {
    process.env.INTERNAL_SERVICE_KEY = previousSecret;
  });

  it('rejects raw spoofed identity headers without a signed context', () => {
    const { context } = createContext({
      'x-user-id': 'attacker',
      'x-organization-id': 'victim-org',
    });

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(context)).toThrow('Missing signed internal context');
  });

  it('accepts a valid signed internal context and attaches the request user', () => {
    const now = Date.now();
    const { context, request } = createContext({
      'x-collabute-internal-context': signContext({
        userId: 'user-1',
        organizationId: 'org-1',
        userRole: 'admin',
        userPermissions: 'task:view,task:create',
        iat: now,
        exp: now + 60_000,
      }),
    });

    expect(guard.canActivate(context)).toBe(true);
    expect((request as typeof request & { user?: unknown }).user).toEqual({
      id: 'user-1',
      organizationId: 'org-1',
      role: 'admin',
      permissions: ['task:view', 'task:create'],
    });
  });

  it('rejects tampered signed contexts', () => {
    const now = Date.now();
    const signed = signContext({
      userId: 'user-1',
      organizationId: 'org-1',
      iat: now,
      exp: now + 60_000,
    });
    const { context } = createContext({
      'x-collabute-internal-context': `${signed.slice(0, -1)}x`,
    });

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(context)).toThrow('Invalid signed internal context signature');
  });

  it('rejects a gateway v2 context with the wrong service audience', () => {
    const now = Date.now();
    const { context, request } = createContext({
      'x-collabute-internal-context': signContext({
        version: 2,
        audience: 'meeting',
        method: 'GET',
        path: '/tasks',
        jti: 'request-1',
        userId: 'user-1',
        organizationId: 'org-1',
        iat: now,
        exp: now + 60_000,
      }),
    });
    Object.assign(request, { method: 'GET', originalUrl: '/tasks' });

    expect(() => guard.canActivate(context)).toThrow('Invalid signed internal context binding');
  });

  it('rejects expired signed contexts', () => {
    const now = Date.now();
    const { context } = createContext({
      'x-collabute-internal-context': signContext({
        userId: 'user-1',
        organizationId: 'org-1',
        iat: now - 120_000,
        exp: now - 60_000,
      }),
    });

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(context)).toThrow('Expired signed internal context');
  });
});
