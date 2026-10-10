import { Module } from '@nestjs/common';
import { ExternalTasksModule } from '../external-tasks/external-tasks.module';
import { ActionTasksController } from './action-tasks.controller';
import { ActionTasksService } from './action-tasks.service';

@Module({
  imports: [ExternalTasksModule],
  controllers: [ActionTasksController],
  providers: [ActionTasksService],
})
export class ActionTasksModule {}
