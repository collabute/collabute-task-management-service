import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  Query,
  HttpCode,
  HttpStatus,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { PosthogAnalyticsService } from '../ai';
import {
  TASK_ANALYTICS_EVENTS,
  trackTaskEvent,
} from '../analytics/collabute-analytics';
import { CurrentUser, type RequestUser } from '../common/decorators/current-user.decorator';
import { InternalAuthGuard } from '../common/guards';
import { SuggestionsService } from './suggestions.service';
import { SuggestionGeneratorService } from './suggestion-generator.service';
import { SuggestionExecutorService } from './suggestion-executor.service';
import { SuggestionModifierService } from './suggestion-modifier.service';
import { NotificationGeneratorService } from './notification-generator.service';
import { TriageService } from './triage.service';
import { InboxClient } from '../common';
import type {
  SuggestionStatus,
  TaskProviderType,
  NormalizedTaskPriority,
} from '../database/schema';

interface ListSuggestionsQuery {
  userId?: string;
  status?: SuggestionStatus;
  meetingId?: string;
  limit?: string;
  offset?: string;
}

interface ParticipantInput {
  displayName: string;
  email?: string;
  platformUserId?: string;
}

interface LinearTeamMemberInput {
  linearUserId: string;
  displayName: string;
  email?: string;
  platformUserId?: string;
}

interface TranscriptSegmentInput {
  text: string;
  startTime: number;
  endTime?: number;
  speakerLabel?: string;
  speakerName?: string;
}

interface ExistingTaskInput {
  id: string;
  externalId: string;
  externalKey: string;
  title: string;
  description?: string;
  status: string;
  priority: string;
}

interface GenerateSuggestionsBody {
  meetingId: string;
  organizationId: string;
  userId: string;
  transcriptSummary: string;
  actionItems?: string[];
  connectionId?: string;
  providerType?: TaskProviderType;
  targetProjectId?: string;
  // Enhanced context for intelligent suggestions
  participants?: ParticipantInput[];
  linearTeamMembers?: LinearTeamMemberInput[];
  transcriptSegments?: TranscriptSegmentInput[];
  existingTasks?: ExistingTaskInput[];
  meetingStartTime?: string; // ISO string
  sprintEndDate?: string; // ISO string
}

interface ApproveSuggestionBody {
  /** Optional - when omitted, user comes from X-User-ID (gateway auth). Used only for internal callers. */
  userId?: string;
  modifications?: {
    title?: string;
    description?: string;
    priority?: NormalizedTaskPriority;
    dueDate?: string;
    assigneeId?: string;
  };
}

interface RejectSuggestionBody {
  /** Optional - when omitted, user comes from X-User-ID (gateway auth). Used only for internal callers. */
  userId?: string;
  reason?: string;
}

interface ModifySuggestionBody {
  /** Optional - when omitted, user comes from X-User-ID (gateway auth). Used only for internal callers. */
  userId?: string;
  prompt?: string;
}

@Controller('suggestions')
@UseGuards(InternalAuthGuard)
export class SuggestionsController {
  constructor(
    private readonly suggestionsService: SuggestionsService,
    private readonly generatorService: SuggestionGeneratorService,
    private readonly executorService: SuggestionExecutorService,
    private readonly modifierService: SuggestionModifierService,
    private readonly notificationGenerator: NotificationGeneratorService,
    private readonly triageService: TriageService,
    private readonly inboxClient: InboxClient,
    private readonly analytics: PosthogAnalyticsService,
  ) {}

  @Get()
  async list(
    @CurrentUser() user: RequestUser | undefined,
    @Query('organizationId') organizationId?: string,
    @Query() query: ListSuggestionsQuery = {},
  ) {
    const resolvedOrganizationId = user?.organizationId ?? organizationId;
    if (!resolvedOrganizationId) {
      throw new BadRequestException('Missing organization context');
    }

    const suggestions = await this.suggestionsService.list({
      organizationId: resolvedOrganizationId,
      userId: query.userId,
      status: query.status,
      meetingId: query.meetingId,
      limit: this.parseIntParam(query.limit, 'limit'),
      offset: this.parseIntParam(query.offset, 'offset'),
    });

    return { suggestions };
  }

  @Get('pending-count')
  async getPendingCount(
    @CurrentUser() user: RequestUser | undefined,
    @Query('organizationId') organizationId?: string,
    @Query('userId') userId?: string,
  ) {
    const resolvedOrganizationId = user?.organizationId ?? organizationId;
    if (!resolvedOrganizationId) {
      throw new BadRequestException('Missing organization context');
    }

    const count = await this.suggestionsService.getPendingCount(resolvedOrganizationId, userId);
    return { count };
  }

  @Get(':id')
  async getById(@Param('id') id: string, @CurrentUser() user: RequestUser | undefined) {
    const organizationId = user?.organizationId;
    if (!organizationId) {
      throw new BadRequestException('Missing organization context');
    }

    const suggestion = await this.suggestionsService.getById(id, organizationId);

    if (!suggestion) {
      return { suggestion: null };
    }

    return { suggestion };
  }

  @Post('generate')
  @HttpCode(HttpStatus.OK)
  async generate(
    @CurrentUser() user: RequestUser | undefined,
    @Body() body: GenerateSuggestionsBody,
  ) {
    const organizationId = user?.organizationId;
    const userId = user?.id;
    if (!organizationId || !userId) {
      throw new BadRequestException('Missing user context');
    }

    const suggestionIds = await this.generatorService.generateFromMeeting({
      meetingId: body.meetingId,
      organizationId,
      userId,
      transcriptSummary: body.transcriptSummary,
      actionItems: body.actionItems,
      connectionId: body.connectionId,
      providerType: body.providerType,
      targetProjectId: body.targetProjectId,
      // Enhanced context for intelligent suggestions
      participants: body.participants,
      linearTeamMembers: body.linearTeamMembers,
      transcriptSegments: body.transcriptSegments,
      existingTasks: body.existingTasks,
      meetingStartTime: body.meetingStartTime ? new Date(body.meetingStartTime) : undefined,
      sprintEndDate: body.sprintEndDate ? new Date(body.sprintEndDate) : undefined,
    });

    // Fire-and-forget triage after generation
    if (suggestionIds.length > 0) {
      void this.triageService.triageSuggestions(suggestionIds, organizationId);

      // Create inbox notification (SUGGESTION_CREATED)
      if (this.inboxClient.isAvailable()) {
        void this.createSuggestionInboxNotification(
          userId,
          organizationId,
          body.meetingId,
          suggestionIds,
          body.transcriptSummary,
        );
      }
    }

    return {
      success: true,
      generatedCount: suggestionIds.length,
      suggestionIds,
    };
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  async approve(
    @Param('id') id: string,
    @CurrentUser() user: RequestUser | undefined,
    @Body() body: ApproveSuggestionBody = {},
  ) {
    // User comes from X-User-ID (gateway injects from Bearer token). Same pattern as external-tasks, linear.
    const userId = user?.id;
    const organizationId = user?.organizationId;
    if (!userId || !organizationId) {
      throw new BadRequestException('Missing user context');
    }

    const result = await this.executorService.approve({
      suggestionId: id,
      userId,
      organizationId,
      modifications: body.modifications
        ? {
            ...body.modifications,
            dueDate: body.modifications.dueDate ? new Date(body.modifications.dueDate) : undefined,
          }
        : undefined,
    });

    return { result };
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  async reject(
    @Param('id') id: string,
    @CurrentUser() user: RequestUser | undefined,
    @Body() body: RejectSuggestionBody = {},
  ) {
    // User comes from X-User-ID (gateway injects from Bearer token). Same pattern as external-tasks, linear.
    const userId = user?.id;
    const organizationId = user?.organizationId;
    if (!userId || !organizationId) {
      throw new BadRequestException('Missing user context');
    }

    await this.executorService.reject({
      suggestionId: id,
      userId,
      organizationId,
      reason: body.reason,
    });

    return { success: true };
  }

  @Patch(':id/modify')
  @HttpCode(HttpStatus.OK)
  async modify(
    @Param('id') id: string,
    @CurrentUser() user: RequestUser | undefined,
    @Body() body: ModifySuggestionBody = {},
  ) {
    return this.modifySuggestion(id, user, body);
  }

  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  async updateSuggestion(
    @Param('id') id: string,
    @CurrentUser() user: RequestUser | undefined,
    @Body() body: ModifySuggestionBody = {},
  ) {
    return this.modifySuggestion(id, user, body);
  }

  @Patch(':id/transform')
  @HttpCode(HttpStatus.OK)
  async transformToUpdate(
    @Param('id') id: string,
    @CurrentUser() user: RequestUser | undefined,
    @Body() body: { targetExternalTaskKey: string },
  ) {
    const organizationId = user?.organizationId;
    if (!organizationId) {
      throw new BadRequestException('Missing organization context');
    }

    const suggestion = await this.suggestionsService.transformToUpdate(
      id,
      body.targetExternalTaskKey,
      organizationId,
    );

    return { suggestion };
  }

  private async modifySuggestion(
    id: string,
    user: RequestUser | undefined,
    body: ModifySuggestionBody,
  ) {
    if (!user?.id && body.userId) {
      throw new BadRequestException('Missing organization context');
    }

    const userId = user?.id;
    if (!userId) {
      throw new BadRequestException('Missing user context');
    }

    const organizationId = user?.organizationId;
    if (!organizationId) {
      throw new BadRequestException('Missing organization context');
    }

    if (!body.prompt?.trim()) {
      throw new BadRequestException('Prompt is required');
    }

    const result = await this.modifierService.modify({
      suggestionId: id,
      userId,
      organizationId,
      prompt: body.prompt,
    });

    if (result.clarification) {
      return {
        suggestion: result.suggestion,
        clarification: result.clarification,
      };
    }

    return { suggestion: result.suggestion };
  }

  private async createSuggestionInboxNotification(
    userId: string,
    organizationId: string,
    meetingId: string,
    suggestionIds: string[],
    transcriptSummary: string,
  ): Promise<void> {
    try {
      const suggestions = await Promise.all(
        suggestionIds.map((id) => this.suggestionsService.getById(id, organizationId)),
      );
      const validSuggestions = suggestions.filter((s): s is NonNullable<typeof s> => s !== null);
      if (validSuggestions.length === 0) return;

      const meetingTitle = transcriptSummary.slice(0, 50).trim() || 'Meeting';
      const content = await this.notificationGenerator.generateSuggestionNotification({
        suggestions: validSuggestions,
        meetingTitle,
        meetingBrief: transcriptSummary.slice(0, 300),
      });

      const notification = await this.inboxClient.createAndEmitNotification({
        userId,
        organizationId,
        category: 'TICKET_UPDATE',
        type: 'SUGGESTION_CREATED',
        title: content.title,
        description: content.description,
        sourceType: 'MEETING',
        sourceId: meetingId,
        actionUrl: `/meetings/${meetingId}`,
      });

      if (notification) {
        trackTaskEvent(this.analytics, {
          event: TASK_ANALYTICS_EVENTS.NOTIFICATION_TICKETS_READY,
          distinctId: userId,
          organizationId,
          traceId: `tickets_ready_${meetingId}`,
          properties: {
            meetingId,
            notificationId: notification.id,
            suggestionCount: validSuggestions.length,
          },
        });
      }
    } catch (error) {
      // Fire-and-forget; don't fail the main flow
      console.error('Failed to create suggestion inbox notification', error);
    }
  }

  private parseIntParam(value: string | undefined, name: string): number | undefined {
    if (!value) return undefined;
    const parsed = parseInt(value, 10);
    if (isNaN(parsed)) {
      throw new BadRequestException(`Invalid ${name}: must be a number`);
    }
    return parsed;
  }
}
