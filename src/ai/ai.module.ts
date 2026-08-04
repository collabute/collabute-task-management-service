import { Module } from '@nestjs/common';
import { OpenRouterService } from './openrouter.service';
import { PosthogAnalyticsService } from './posthog-analytics.service';

@Module({
  providers: [OpenRouterService, PosthogAnalyticsService],
  exports: [OpenRouterService, PosthogAnalyticsService],
})
export class AiModule {}
