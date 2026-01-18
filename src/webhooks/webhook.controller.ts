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
    @Body() payload: unknown,
    @Req() req: RawBodyRequest<Request>,
  ): Promise<{ received: boolean }> {
    // Get raw body for signature verification
    const rawBody = req.rawBody?.toString() ?? JSON.stringify(payload);

    await this.webhookService.processLinearWebhook(
      rawBody,
      signature ?? '',
      payload as any,
    );

    return { received: true };
  }
}
