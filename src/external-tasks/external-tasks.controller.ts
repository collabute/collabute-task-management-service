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
} from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser, InternalAuthGuard, type RequestUser } from '../common';
import { ZodValidationPipe } from '../common/pipes';
import { ExternalTasksService } from './external-tasks.service';
import type { TaskProviderType, NormalizedTaskStatus } from '../providers/types';

const SyncRequestSchema = z.object({
  providerType: z.enum(['LINEAR', 'JIRA', 'ASANA', 'MONDAY']).default('LINEAR'),
  projectId: z.string().optional(),
  fullSync: z.boolean().optional().default(false),
});

const CreateTaskSchema = z.object({
  providerType: z.enum(['LINEAR', 'JIRA', 'ASANA', 'MONDAY']).default('LINEAR'),
  title: z.string().min(1),
  description: z.string().optional(),
  priority: z.enum(['NONE', 'LOW', 'MEDIUM', 'HIGH', 'URGENT']).optional(),
  assigneeExternalId: z.string().optional(),
  dueDate: z.string().datetime().optional(),
  projectId: z.string().optional(),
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
  constructor(private readonly externalTasksService: ExternalTasksService) {}

  @Get()
  async listTasks(
    @CurrentUser() user: RequestUser,
    @Query('providerType') providerType?: TaskProviderType,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    const result = await this.externalTasksService.listTasks(user.organizationId, {
      providerType,
      status: status as any,
      limit: limit ? parseInt(limit, 10) : undefined,
      offset: offset ? parseInt(offset, 10) : undefined,
    });

    return {
      tasks: result.tasks,
      total: result.total,
    };
  }

  @Get(':id')
  async getTask(@Param('id') id: string) {
    const task = await this.externalTasksService.getTask(id);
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
    const result = await this.externalTasksService.syncFromProvider(
      user.organizationId,
      body.providerType as TaskProviderType,
      {
        projectId: body.projectId,
        fullSync: body.fullSync,
      },
    );

    return {
      success: result.errors.length === 0,
      created: result.created,
      updated: result.updated,
      deleted: result.deleted,
      errors: result.errors,
    };
  }

  @Post()
  async createTask(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(CreateTaskSchema))
    body: z.infer<typeof CreateTaskSchema>,
  ) {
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

    return { task };
  }

  @Patch(':id')
  async updateTask(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateTaskSchema))
    body: z.infer<typeof UpdateTaskSchema>,
  ) {
    const task = await this.externalTasksService.updateInProvider(id, {
      title: body.title,
      description: body.description,
      status: body.status as NormalizedTaskStatus | undefined,
      priority: body.priority,
      assigneeExternalId: body.assigneeExternalId ?? undefined,
      dueDate: body.dueDate === null ? null : body.dueDate ? new Date(body.dueDate) : undefined,
    });

    return { task };
  }
}
