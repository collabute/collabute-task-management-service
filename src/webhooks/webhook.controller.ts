import {
  Controller,
  Post,
  Headers,
  Body,
  Req,
  HttpCode,
  HttpStatus,
  RawBodyRequest,
} from '@nestjs/common';
import type { Request } from 'express';
import { Public } from '../common';
import { WebhookService } from './webhook.service';
import type { LinearWebhookPayload } from '../linear/linear.types';
import type { JiraWebhookPayload } from '../jira/jira.types';

@Controller('webhooks')
export class WebhookController {
  constructor(private readonly webhookService: WebhookService) {}

  /**
   * Linear webhook endpoint
   * Receives issue create/update/delete events
   */
  @Post('linear')
  @Public()
  @HttpCode(HttpStatus.OK)
  async handleLinearWebhook(
    @Headers('linear-signature') signature: string,
    @Body() payload: LinearWebhookPayload,
    @Req() req: RawBodyRequest<Request>,
  ): Promise<{ received: boolean }> {
    // Get raw body for signature verification
    const rawBody = req.rawBody?.toString() ?? JSON.stringify(payload);

    await this.webhookService.processLinearWebhook(rawBody, signature ?? '', payload);

    return { received: true };
  }

  /**
   * Jira webhook endpoint
   * Receives issue create/update/delete events
   */
  @Post('jira')
  @Public()
  @HttpCode(HttpStatus.OK)
  async handleJiraWebhook(
    @Headers('x-hub-signature-256') signature: string,
    @Headers('authorization') authorization: string,
    @Body() payload: JiraWebhookPayload,
    @Req() req: RawBodyRequest<Request>,
  ): Promise<{ received: boolean }> {
    const rawBody = req.rawBody?.toString() ?? JSON.stringify(payload);

    await this.webhookService.processJiraWebhook(rawBody, signature ?? '', authorization ?? '', payload);

    return { received: true };
  }
}
