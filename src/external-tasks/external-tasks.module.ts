import { Module } from '@nestjs/common';
import { ExternalTasksController } from './external-tasks.controller';
import { ExternalTasksService } from './external-tasks.service';
import { ProvidersModule } from '../providers';
import { CommonModule } from '../common';

@Module({
  imports: [ProvidersModule, CommonModule],
  controllers: [ExternalTasksController],
  providers: [ExternalTasksService],
  exports: [ExternalTasksService],
})
export class ExternalTasksModule {}
