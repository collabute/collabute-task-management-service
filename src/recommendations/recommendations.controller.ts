import { Controller, Post, Body, UseGuards } from '@nestjs/common';
import { InternalServiceGuard } from '../common/guards/internal-service.guard';
import { RecommendationTaskService } from './recommendation-task.service';

interface CreateTaskFromRecommendationDto {
  recommendationId: string;
  organizationId: string;
  userId: string;
}

@Controller('internal/recommendations')
@UseGuards(InternalServiceGuard)
export class RecommendationsController {
  constructor(
    private readonly recommendationTaskService: RecommendationTaskService,
  ) {}

  @Post('create-task')
  async createTaskFromRecommendation(
    @Body() dto: CreateTaskFromRecommendationDto,
  ) {
    const suggestionId =
      await this.recommendationTaskService.createTaskFromRecommendation(dto);
    return { success: true, suggestionId };
  }
}
