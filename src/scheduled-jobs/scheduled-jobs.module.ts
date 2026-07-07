import { Module, forwardRef } from '@nestjs/common';
import { ExternalTasksModule } from '../external-tasks/external-tasks.module';
import { InboxClient } from '../common/clients/inbox.client';
import { CronLockService } from './cron-lock.service';
import { ScheduledJobsService } from './scheduled-jobs.service';

@Module({
  imports: [forwardRef(() => ExternalTasksModule)],
  providers: [CronLockService, ScheduledJobsService, InboxClient],
})
export class ScheduledJobsModule {}
