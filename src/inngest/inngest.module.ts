import { Global, Module, forwardRef } from '@nestjs/common';
import { InngestService } from './inngest.service';
import { InngestController } from './inngest.controller';
import { ExternalTasksModule } from '../external-tasks/external-tasks.module';

@Global()
@Module({
  imports: [forwardRef(() => ExternalTasksModule)],
  controllers: [InngestController],
  providers: [InngestService],
  exports: [InngestService],
})
export class InngestModule {}
