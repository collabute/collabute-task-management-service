import { Global, Module, forwardRef } from '@nestjs/common';
import { InngestService } from './inngest.service';
import { InngestController } from './inngest.controller';
import { ExternalTasksModule } from '../external-tasks/external-tasks.module';
import { InboxClient } from '../common/clients/inbox.client';

@Global()
@Module({
  imports: [forwardRef(() => ExternalTasksModule)],
  controllers: [InngestController],
  providers: [InngestService, InboxClient],
  exports: [InngestService],
})
export class InngestModule {}
