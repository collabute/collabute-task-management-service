import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  Post,
  UseGuards,
} from '@nestjs/common';
import { InternalServiceGuard } from '../common/guards/internal-service.guard';
import { RecommendationTaskService } from './recommendation-task.service';

interface CreateTaskFromRecommendationDto {
  recommendationId: string;
  organizationId: string;
  userId: string;
}

interface RecommendationEvidenceRequestDto {
  query: string;
  topK?: number;
}

interface RecommendationSynthesisRequestDto extends RecommendationEvidenceRequestDto {
  evidence?: Array<{
    id: string;
    title: string;
    description?: string;
    score: number;
    sourceReferences: Array<{
      type: 'suggestion' | 'meeting' | 'feedback' | 'insight' | 'recommendation';
      id: string;
      label: string;
      excerpt?: string;
    }>;
    createdAt: string;
  }>;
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

  @Post('evidence')
  async getRecommendationEvidence(
    @Body() dto: RecommendationEvidenceRequestDto,
    @Headers('x-organization-id') organizationIdHeader: string | undefined,
  ) {
    const organizationId = organizationIdHeader?.trim();
    if (!organizationId) {
      throw new BadRequestException('Missing x-organization-id header');
    }
    if (!dto.query || !dto.query.trim()) {
      throw new BadRequestException('query is required');
    }

    const topK = Math.max(1, Math.min(50, dto.topK ?? 8));
    const evidence =
      await this.recommendationTaskService.generateRecommendationEvidence({
        organizationId,
        query: dto.query.trim(),
        topK,
      });

    return {
      query: dto.query.trim(),
      mode: 'memory_first',
      source: 'task_service',
      evidence,
      sources: Array.from(
        new Set(
          evidence.flatMap((item) =>
            item.sourceReferences.map((reference) => reference.type),
          ),
        ),
      ),
    };
  }

  @Post('synthesize')
  async synthesizeRecommendationAnswer(
    @Body() dto: RecommendationSynthesisRequestDto,
    @Headers('x-organization-id') organizationIdHeader: string | undefined,
  ) {
    const organizationId = organizationIdHeader?.trim();
    if (!organizationId) {
      throw new BadRequestException('Missing x-organization-id header');
    }
    if (!dto.query || !dto.query.trim()) {
      throw new BadRequestException('query is required');
    }

    const evidence =
      dto.evidence && dto.evidence.length > 0
        ? dto.evidence
        : await this.recommendationTaskService.generateRecommendationEvidence({
            organizationId,
            query: dto.query.trim(),
            topK: Math.max(1, Math.min(50, dto.topK ?? 8)),
          });

    const synthesis = this.recommendationTaskService.synthesizeRecommendationAnswer({
      query: dto.query.trim(),
      evidence,
    });

    return {
      query: dto.query.trim(),
      answer: synthesis.answer,
      evidence,
      sourcesUsed: synthesis.sourcesUsed,
    };
  }
}
