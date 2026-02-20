import { Module } from '@nestjs/common';
import { RecommendationTaskService } from './recommendation-task.service';
import { RecommendationsController } from './recommendations.controller';
import { AiModule } from '../ai/ai.module';
import { CommonModule } from '../common/common.module';
import { GatewayMemoryClient } from '../common';
import { DatabaseModule } from '../database/database.module';

@Module({
  imports: [AiModule, CommonModule, DatabaseModule],
  controllers: [RecommendationsController],
  providers: [RecommendationTaskService, GatewayMemoryClient],
  exports: [RecommendationTaskService],
})
export class RecommendationsModule {}
