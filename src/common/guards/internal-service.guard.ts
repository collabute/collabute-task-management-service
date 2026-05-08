import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';

/**
 * Guard for internal service-to-service communication.
 * Validates the x-internal-service-key header.
 */
@Injectable()
export class InternalServiceGuard implements CanActivate {
  private readonly logger = new Logger(InternalServiceGuard.name);
  private readonly serviceKey: string | undefined;

  constructor(private readonly configService: ConfigService) {
    this.serviceKey = this.configService.get<string>('INTERNAL_SERVICE_KEY');
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();

    // Get service key from header
    const providedKey = request.headers['x-internal-service-key'] as string | undefined;

    if (!this.serviceKey) {
      this.logger.error('INTERNAL_SERVICE_KEY not configured');
      throw new UnauthorizedException('Internal service authentication is not configured');
    }

    // Validate service key
    if (!providedKey || providedKey !== this.serviceKey) {
      this.logger.warn('Invalid or missing internal service key');
      throw new UnauthorizedException('Invalid service authentication');
    }

    // Get organization ID from header (required for data access)
    const organizationId = request.headers['x-organization-id'] as string | undefined;

    if (!organizationId) {
      throw new UnauthorizedException('Missing organization identification');
    }

    return true;
  }
}
