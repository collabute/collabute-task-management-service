import { Module } from '@nestjs/common';
import { RecommendationTaskService } from './recommendation-task.service';
import { RecommendationsController } from './recommendations.controller';

@Module({
  controllers: [RecommendationsController],
  providers: [RecommendationTaskService],
  exports: [RecommendationTaskService],
})
export class RecommendationsModule {}
