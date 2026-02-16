import { Module } from '@nestjs/common';
import { ExternalTasksController } from './external-tasks.controller';
import { ExternalTasksService } from './external-tasks.service';
import { AutoAssignService } from './auto-assign.service';
import { GatewayMemoryClient, CommonModule } from '../common';
import { ProvidersModule } from '../providers';
import { AiModule } from '../ai/ai.module';

@Module({
  imports: [ProvidersModule, CommonModule, AiModule],
  controllers: [ExternalTasksController],
  providers: [ExternalTasksService, AutoAssignService, GatewayMemoryClient],
  exports: [ExternalTasksService],
})
export class ExternalTasksModule {}
