import { Body, Controller, Post } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser, ZodValidationPipe, type RequestUser } from '../common';
import { ActionTasksService, type CreateActionTaskResult } from './action-tasks.service';

const CreateActionTaskSchema = z.object({
  actionId: z.string().min(1).max(128),
  meetingId: z.string().min(1).max(128),
  title: z.string().trim().min(1).max(500),
  description: z.string().max(20_000).optional(),
  providerType: z.enum(['LINEAR', 'JIRA', 'ASANA', 'MONDAY']).optional(),
  assigneeExternalId: z.string().min(1).optional(),
  assigneeName: z.string().trim().min(1).max(200).optional(),
  // A date ("2026-10-17") or a full timestamp.
  dueDate: z
    .string()
    .refine((value) => !Number.isNaN(Date.parse(value)), 'Invalid date')
    .optional(),
  sourceSegmentId: z.string().min(1).optional(),
  sourceStartTime: z.number().nonnegative().optional(),
});

/**
 * Service-to-service: meeting-service files tickets for smart actions here.
 * Organization and user come from the signed internal context.
 */
@Controller('internal/tasks')
export class ActionTasksController {
  constructor(private readonly actionTasks: ActionTasksService) {}

  @Post()
  async create(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(CreateActionTaskSchema))
    body: z.infer<typeof CreateActionTaskSchema>,
  ): Promise<CreateActionTaskResult> {
    return this.actionTasks.create(user.organizationId, {
      ...body,
      dueDate: body.dueDate ? new Date(body.dueDate) : undefined,
    });
  }
}
