import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Langfuse } from 'langfuse';

@Injectable()
export class LangfuseService implements OnModuleDestroy {
  private readonly logger = new Logger(LangfuseService.name);
  private readonly client: Langfuse | null;

  constructor(private readonly configService: ConfigService) {
    const publicKey = this.configService.get<string>('LANGFUSE_PUBLIC_KEY');
    const secretKey = this.configService.get<string>('LANGFUSE_SECRET_KEY');
    const baseUrl = this.configService.get<string>('LANGFUSE_BASE_URL');

    if (!publicKey || !secretKey) {
      this.logger.warn('Langfuse not configured - tracing disabled');
      this.client = null;
    } else {
      this.client = new Langfuse({
        publicKey,
        secretKey,
        baseUrl: baseUrl || 'https://cloud.langfuse.com',
      });
      this.logger.log('Langfuse tracing enabled');
    }
  }

  async onModuleDestroy() {
    if (this.client) {
      await this.client.shutdownAsync();
    }
  }

  isEnabled(): boolean {
    return this.client !== null;
  }

  createTrace(options: {
    name: string;
    userId?: string;
    sessionId?: string;
    input?: unknown;
    metadata?: Record<string, unknown>;
  }) {
    if (!this.client) return null;

    return this.client.trace({
      name: options.name,
      userId: options.userId,
      sessionId: options.sessionId,
      input: options.input,
      metadata: options.metadata,
    });
  }

  async flush() {
    if (this.client) {
      await this.client.flushAsync();
    }
  }
}
