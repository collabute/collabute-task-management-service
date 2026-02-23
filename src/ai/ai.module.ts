import { Module } from '@nestjs/common';
import { VercelAiService } from './vercel-ai.service';
import { PosthogAnalyticsService } from './posthog-analytics.service';

@Module({
  providers: [VercelAiService, PosthogAnalyticsService],
  exports: [VercelAiService, PosthogAnalyticsService],
})
export class AiModule {}
