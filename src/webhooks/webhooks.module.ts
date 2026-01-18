import { Module } from '@nestjs/common';
import { WebhookController } from './webhook.controller';
import { WebhookService } from './webhook.service';
import { ExternalTasksModule } from '../external-tasks';
import { InngestModule } from '../inngest';

@Module({
  imports: [ExternalTasksModule, InngestModule],
  controllers: [WebhookController],
  providers: [WebhookService],
  exports: [WebhookService],
})
export class WebhooksModule {}
