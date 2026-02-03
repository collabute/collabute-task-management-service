import { Module } from '@nestjs/common';
import { LinearApiService } from './linear-api.service';
import { LinearOAuthService } from './linear-oauth.service';
import { LinearSyncService } from './linear-sync.service';
import { LinearUserMatcherService } from './linear-user-matcher.service';
import { LinearController, TaskLinearController } from './linear.controller';

@Module({
  controllers: [LinearController, TaskLinearController],
  providers: [
    LinearOAuthService,
    LinearApiService,
    LinearUserMatcherService,
    LinearSyncService,
  ],
  exports: [LinearApiService, LinearUserMatcherService, LinearSyncService],
})
export class LinearModule {}
