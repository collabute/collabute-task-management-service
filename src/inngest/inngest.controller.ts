import { Controller, All, Req, Res, Logger, OnModuleInit } from '@nestjs/common';
import { serve } from 'inngest/express';
import type { Request, Response } from 'express';
import { Public } from '../common';
import { inngest } from './inngest.client';
import { createInngestFunctions } from './functions';
import { ExternalTasksService } from '../external-tasks/external-tasks.service';
import { DrizzleService } from '../database';
import { InngestService } from './inngest.service';
import { InboxClient } from '../common/clients/inbox.client';

@Controller('inngest')
export class InngestController implements OnModuleInit {
  private readonly logger = new Logger(InngestController.name);
  private handler!: ReturnType<typeof serve>;

  constructor(
    private readonly externalTasksService: ExternalTasksService,
    private readonly drizzle: DrizzleService,
    private readonly inngestService: InngestService,
    private readonly inboxClient: InboxClient,
  ) {}

  onModuleInit() {
    const functions = createInngestFunctions({
      externalTasksService: this.externalTasksService,
      drizzle: this.drizzle,
      inngestService: this.inngestService,
      inboxClient: this.inboxClient,
    });

    this.handler = serve({
      client: inngest,
      functions,
    });

    this.logger.log(`Inngest serve endpoint initialized with ${functions.length} function(s)`);
  }

  @Public()
  @All()
  async handleInngest(@Req() req: Request, @Res() res: Response): Promise<void> {
    this.logger.debug(`Inngest ${req.method} request received`);
    await this.handler(req, res);
  }
}
