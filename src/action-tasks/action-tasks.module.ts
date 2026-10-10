import { Module } from '@nestjs/common';
import { ExternalTasksModule } from '../external-tasks/external-tasks.module';
import { SuggestionsModule } from '../suggestions/suggestions.module';
import { ActionTasksController } from './action-tasks.controller';
import { ActionTasksService } from './action-tasks.service';

@Module({
  imports: [ExternalTasksModule, SuggestionsModule],
  controllers: [ActionTasksController],
  providers: [ActionTasksService],
})
export class ActionTasksModule {}
