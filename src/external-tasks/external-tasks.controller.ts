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
  HttpException,
  Logger,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { CurrentUser, InternalAuthGuard, type RequestUser } from '../common';
import { ZodValidationPipe } from '../common/pipes';
import { ExternalTasksService, EXTERNAL_TASK_LIST_MAX_LIMIT } from './external-tasks.service';
import { InngestService } from '../inngest/inngest.service';
import type { TaskProviderType, NormalizedTaskStatus } from '../providers/types';

const VALID_TASK_STATUSES: NormalizedTaskStatus[] = [
  'BACKLOG',
  'TODO',
  'IN_PROGRESS',
  'IN_REVIEW',
  'DONE',
  'CANCELLED',
];

const providerTypeSchema = z
  .string()
  .transform((s) => s.toUpperCase())
  .pipe(z.enum(['LINEAR', 'JIRA', 'ASANA', 'MONDAY', 'COLLABUTE']))
  .default('LINEAR');

const SyncRequestSchema = z.object({
  providerType: providerTypeSchema,
  projectId: z.string().optional(),
  fullSync: z.boolean().optional().default(false),
});

const CreateTaskSchema = z.object({
  providerType: providerTypeSchema,
  title: z.string().min(1),
  description: z.string().optional(),
  priority: z.enum(['NONE', 'LOW', 'MEDIUM', 'HIGH', 'URGENT']).optional(),
  assigneeExternalId: z.string().optional(),
  dueDate: z.string().datetime().optional(),
  projectId: z.string().optional(),
});

const BulkCreateTaskItemSchema = z.object({
  title: z.string().min(1),
  description: z.string().optional(),
  priority: z.enum(['NONE', 'LOW', 'MEDIUM', 'HIGH', 'URGENT']).optional(),
  assigneeExternalId: z.string().optional(),
  dueDate: z.string().datetime().optional(),
  projectId: z.string().optional(),
});

const BulkCreateTaskSchema = z.object({
  providerType: providerTypeSchema,
  tasks: z.array(BulkCreateTaskItemSchema).min(1).max(10),
});

const UpdateTaskSchema = z.object({
  title: z.string().min(1).optional(),
  description: z.string().optional(),
  status: z.enum(['BACKLOG', 'TODO', 'IN_PROGRESS', 'IN_REVIEW', 'DONE', 'CANCELLED']).optional(),
  priority: z.enum(['NONE', 'LOW', 'MEDIUM', 'HIGH', 'URGENT']).optional(),
  assigneeExternalId: z.string().nullable().optional(),
  dueDate: z.string().datetime().nullable().optional(),
});

@Controller('external-tasks')
@UseGuards(InternalAuthGuard)
export class ExternalTasksController {
  private readonly logger = new Logger(ExternalTasksController.name);

  constructor(
    private readonly externalTasksService: ExternalTasksService,
    private readonly inngestService: InngestService,
  ) {}

  @Get()
  async listTasks(
    @CurrentUser() user: RequestUser,
    @Query('providerType') providerType?: TaskProviderType,
    @Query('status') status?: string,
    @Query('excludeCompleted') excludeCompleted?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    let normalizedStatus: NormalizedTaskStatus | undefined;
    if (status) {
      const upper = status.toUpperCase();
      if (!VALID_TASK_STATUSES.includes(upper as NormalizedTaskStatus)) {
        throw new BadRequestException(
          `Invalid status. Must be one of: ${VALID_TASK_STATUSES.join(', ')}`,
        );
      }
      normalizedStatus = upper as NormalizedTaskStatus;
    }

    const parsedLimit = this.parseIntParam(limit, 'limit');
    if (parsedLimit !== undefined && parsedLimit > EXTERNAL_TASK_LIST_MAX_LIMIT) {
      throw new BadRequestException(`limit cannot exceed ${EXTERNAL_TASK_LIST_MAX_LIMIT}`);
    }
    const parsedOffset = this.parseIntParam(offset, 'offset');

    const result = await this.externalTasksService.listTasks(user.organizationId, {
      providerType,
      status: normalizedStatus,
      excludeCompleted: excludeCompleted === 'true',
      limit: parsedLimit,
      offset: parsedOffset,
    });

    return {
      tasks: result.tasks,
      total: result.total,
    };
  }

  @Get('stats')
  async getStats(
    @CurrentUser() user: RequestUser,
    @Query('providerType') providerType?: TaskProviderType,
  ) {
    return this.externalTasksService.getTaskStats(user.organizationId, providerType);
  }

  @Get('my-tasks')
  async getMyTasks(
    @CurrentUser() user: RequestUser,
    @Query('providerType') providerType?: TaskProviderType,
    @Query('includeCompleted') includeCompleted?: string,
    @Query('limit') limit?: string,
  ) {
    return this.externalTasksService.getMyTasks(user.organizationId, user.id, {
      providerType,
      includeCompleted: includeCompleted === 'true',
      limit: this.parseIntParam(limit, 'limit'),
    });
  }

  @Get('overdue')
  async getOverdueTasks(
    @CurrentUser() user: RequestUser,
    @Query('providerType') providerType?: TaskProviderType,
    @Query('limit') limit?: string,
  ) {
    return this.externalTasksService.getOverdueTasks(user.organizationId, {
      providerType,
      limit: this.parseIntParam(limit, 'limit'),
    });
  }

  @Get('backlog-risk')
  async getBacklogRiskTasks(
    @CurrentUser() user: RequestUser,
    @Query('providerType') providerType: TaskProviderType,
    @Query('projectId') projectId?: string,
    @Query('projectName') projectName?: string,
    @Query('staleDays') staleDays?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('missingDueDate') missingDueDate?: string,
  ) {
    if (!providerType || !['LINEAR', 'JIRA'].includes(providerType.toUpperCase())) {
      throw new BadRequestException('providerType must be LINEAR or JIRA');
    }
    const parsedStaleDays = this.parseIntParam(staleDays, 'staleDays') ?? 30;
    const parsedLimit = this.parseIntParam(limit, 'limit') ?? 25;
    const parsedOffset = this.parseIntParam(offset, 'offset') ?? 0;
    if (parsedStaleDays < 1 || parsedStaleDays > 365) {
      throw new BadRequestException('staleDays must be between 1 and 365');
    }
    if (parsedLimit < 1 || parsedLimit > 50) {
      throw new BadRequestException('limit must be between 1 and 50');
    }
    if (parsedOffset < 0) {
      throw new BadRequestException('offset cannot be negative');
    }

    return this.externalTasksService.getBacklogRiskTasks(user.organizationId, {
      providerType: providerType.toUpperCase() as TaskProviderType,
      projectId: projectId?.trim() || undefined,
      projectName: projectName?.trim() || undefined,
      staleDays: parsedStaleDays,
      limit: parsedLimit,
      offset: parsedOffset,
      missingDueDate: missingDueDate === 'true',
    });
  }

  @Get('activity')
  async getRecentActivity(
    @CurrentUser() user: RequestUser,
    @Query('providerType') providerType?: TaskProviderType,
    @Query('hoursAgo') hoursAgo?: string,
    @Query('limit') limit?: string,
  ) {
    const tasks = await this.externalTasksService.getRecentActivity(user.organizationId, {
      providerType,
      hoursAgo: this.parseIntParam(hoursAgo, 'hoursAgo'),
      limit: this.parseIntParam(limit, 'limit'),
    });
    return { tasks };
  }

  @Get('team-members')
  async getTeamMembers(
    @CurrentUser() user: RequestUser,
    @Query('providerType')
    providerType: TaskProviderType = 'LINEAR' as TaskProviderType,
  ) {
    const members = await this.externalTasksService.getTeamMembers(
      user.organizationId,
      providerType,
    );
    return { members };
  }

  @Get('sync-status')
  async getSyncStatus(
    @CurrentUser() user: RequestUser,
    @Query('providerType')
    providerType: TaskProviderType = 'LINEAR' as TaskProviderType,
  ) {
    return this.externalTasksService.getSyncStatus(user.organizationId, providerType);
  }

  @Get(':id')
  async getTask(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    const task = await this.externalTasksService.getTask(id, user.organizationId);
    if (!task) {
      return { error: 'Task not found' };
    }
    return { task };
  }

  @Post('sync')
  @HttpCode(HttpStatus.OK)
  async syncTasks(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(SyncRequestSchema))
    body: z.infer<typeof SyncRequestSchema>,
  ) {
    await this.inngestService.emitExternalTaskSyncRequested({
      organizationId: user.organizationId,
      providerType: body.providerType as TaskProviderType,
      projectId: body.projectId,
      fullSync: body.fullSync,
    });

    return { status: 'queued' as const };
  }

  @Post(':id/auto-assign')
  @HttpCode(HttpStatus.OK)
  async getAutoAssignSuggestions(@CurrentUser() user: RequestUser, @Param('id') taskId: string) {
    const suggestions = await this.externalTasksService.getAutoAssignSuggestions(
      user.organizationId,
      taskId,
    );

    return { suggestions };
  }

  @Post('bulk')
  async bulkCreateTasks(
    @CurrentUser() user: RequestUser,
    @Req() request: Request,
    @Body(new ZodValidationPipe(BulkCreateTaskSchema))
    body: z.infer<typeof BulkCreateTaskSchema>,
  ) {
    const requestId = this.getRequestId(request);
    this.logger.log(
      `Bulk external task create requested [${requestId}] ${JSON.stringify(
        this.summarizeBulkCreateBody(body),
      )}`,
    );

    try {
      const results = await this.externalTasksService.bulkCreateInProvider(
        user.organizationId,
        body.providerType as TaskProviderType,
        body.tasks.map((t) => ({
          title: t.title,
          description: t.description,
          priority: t.priority,
          assigneeExternalId: t.assigneeExternalId,
          dueDate: t.dueDate ? new Date(t.dueDate) : undefined,
          projectId: t.projectId,
        })),
      );
      this.logger.log(
        `Bulk external task create completed [${requestId}] provider=${body.providerType} success=${
          results.filter((result) => result.success).length
        } failed=${results.filter((result) => !result.success).length}`,
      );
      return { tasks: results };
    } catch (error) {
      this.logger.warn(
        `Bulk external task create failed [${requestId}] ${this.formatErrorForLog(error)}`,
      );
      throw error;
    }
  }

  @Post()
  async createTask(
    @CurrentUser() user: RequestUser,
    @Req() request: Request,
    @Body(new ZodValidationPipe(CreateTaskSchema))
    body: z.infer<typeof CreateTaskSchema>,
  ) {
    const requestId = this.getRequestId(request);
    this.logger.log(
      `External task create requested [${requestId}] ${JSON.stringify(
        this.summarizeCreateBody(body),
      )}`,
    );

    try {
      const task = await this.externalTasksService.createInProvider(
        user.organizationId,
        body.providerType as TaskProviderType,
        {
          title: body.title,
          description: body.description,
          priority: body.priority,
          assigneeExternalId: body.assigneeExternalId,
          dueDate: body.dueDate ? new Date(body.dueDate) : undefined,
          projectId: body.projectId,
        },
      );

      this.logger.log(
        `External task create completed [${requestId}] provider=${body.providerType} key=${task.externalKey}`,
      );

      return { task };
    } catch (error) {
      this.logger.warn(
        `External task create failed [${requestId}] ${this.formatErrorForLog(error)}`,
      );
      throw error;
    }
  }

  @Patch(':id')
  async updateTask(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateTaskSchema))
    body: z.infer<typeof UpdateTaskSchema>,
  ) {
    const task = await this.externalTasksService.updateInProvider(id, user.organizationId, {
      title: body.title,
      description: body.description,
      status: body.status as NormalizedTaskStatus | undefined,
      priority: body.priority,
      assigneeExternalId: body.assigneeExternalId ?? undefined,
      dueDate: body.dueDate === null ? null : body.dueDate ? new Date(body.dueDate) : undefined,
    });

    return { task };
  }

  private parseIntParam(value: string | undefined, name: string): number | undefined {
    if (!value) return undefined;
    const parsed = parseInt(value, 10);
    if (isNaN(parsed)) {
      throw new BadRequestException(`Invalid ${name}: must be a number`);
    }
    return parsed;
  }

  private getRequestId(request: Request): string {
    const incoming = request.headers['x-request-id'];
    return typeof incoming === 'string' && incoming.trim().length > 0 ? incoming : 'missing';
  }

  private summarizeCreateBody(body: z.infer<typeof CreateTaskSchema>) {
    return {
      providerType: body.providerType,
      titleLength: body.title.length,
      hasDescription: Boolean(body.description),
      priority: body.priority,
      dueDate: body.dueDate,
      projectId: body.projectId,
      hasAssigneeExternalId: Boolean(body.assigneeExternalId),
    };
  }

  private summarizeBulkCreateBody(body: z.infer<typeof BulkCreateTaskSchema>) {
    return {
      providerType: body.providerType,
      taskCount: body.tasks.length,
      tasks: body.tasks.map((task, index) => ({
        index,
        titleLength: task.title.length,
        hasDescription: Boolean(task.description),
        priority: task.priority,
        dueDate: task.dueDate,
        projectId: task.projectId,
        hasAssigneeExternalId: Boolean(task.assigneeExternalId),
      })),
    };
  }

  private formatErrorForLog(error: unknown): string {
    if (error instanceof HttpException) {
      const response = error.getResponse();
      if (response && typeof response === 'object') {
        const body = response as Record<string, unknown>;
        return JSON.stringify({
          status: error.getStatus(),
          code: body.code,
          message: body.message ?? error.message,
          details: body.details,
        });
      }
    }

    if (error instanceof Error) {
      return `${error.name}: ${error.message}`;
    }
    return String(error);
  }
}
