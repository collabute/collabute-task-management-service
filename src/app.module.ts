import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { ConfigModule } from './config';
import { DatabaseModule } from './database';
import { CommonModule } from './common';
import { RedisModule } from './redis';
import { InngestModule } from './inngest';
import { LinearModule } from './linear';
import { JiraModule } from './jira/jira.module';
import { ProvidersModule } from './providers';
import { ExternalTasksModule } from './external-tasks';
import { ActionTasksModule } from './action-tasks/action-tasks.module';
import { WebhooksModule } from './webhooks';
import { AiModule } from './ai';
import { SuggestionsModule } from './suggestions';
import { ContextGraphModule } from './context-graph/context-graph.module';
import { RecommendationsModule } from './recommendations/recommendations.module';
import { TaskAiModule } from './task-ai';
import { ScheduledJobsModule } from './scheduled-jobs/scheduled-jobs.module';
import { AppController } from './app.controller';

@Module({
  imports: [
    ConfigModule,
    DatabaseModule,
    CommonModule,
    RedisModule,
    InngestModule,
    LinearModule,
    JiraModule,
    ProvidersModule,
    ExternalTasksModule,
    ActionTasksModule,
    WebhooksModule,
    AiModule,
    SuggestionsModule,
    RecommendationsModule,
    ContextGraphModule,
    TaskAiModule,
    ScheduleModule.forRoot(),
    ScheduledJobsModule,
  ],
  controllers: [AppController],
})
export class AppModule {}
