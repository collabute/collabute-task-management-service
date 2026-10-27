import { Body, Controller, Get, Logger, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { CurrentUser, InternalAuthGuard, type RequestUser, ZodValidationPipe } from '../common';
import { TaskAiService } from './task-ai.service';
import {
  type TaskChatBody,
  type TaskInsightRequest,
  type TaskListChatRequest,
  TaskInsightRequestSchema,
  TaskChatBodySchema,
  TaskListChatRequestSchema,
} from './task-ai.types';

@Controller('tasks')
@UseGuards(InternalAuthGuard)
export class TaskAiController {
  private readonly logger = new Logger(TaskAiController.name);

  constructor(private readonly taskAiService: TaskAiService) {}

  /**
   * Get persisted chat messages for a task.
   * GET /tasks/:taskId/ai/messages
   */
  @Get(':taskId/ai/messages')
  async getMessages(@CurrentUser() user: RequestUser, @Param('taskId') taskId: string) {
    this.logger.log(`Task messages request: task=${taskId}, user=${user.id}`);
    const messages = await this.taskAiService.getMessages(taskId, user.id, user.organizationId);
    return { messages };
  }

  /**
   * Generate an AI insight for a task.
   * POST /tasks/:taskId/ai/insight
   */
  @Post(':taskId/ai/insight')
  async getInsight(
    @CurrentUser() user: RequestUser,
    @Param('taskId') taskId: string,
    @Body(new ZodValidationPipe(TaskInsightRequestSchema))
    parsed: TaskInsightRequest,
  ) {
    this.logger.log(
      `Task insight request: task=${taskId}, provider=${parsed.providerType}, user=${user.id}`,
    );

    return this.taskAiService.getInsight(taskId, user.organizationId);
  }

  /**
   * Stream a task-list-level AI chat response.
   * POST /tasks/ai/stream  (SSE)
   */
  @Post('ai/stream')
  async streamTaskListChat(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(TaskListChatRequestSchema))
    parsed: TaskListChatRequest,
    @Res() res: Response,
  ): Promise<void> {
    this.logger.log(`Task-list chat stream: provider=${parsed.providerType}, user=${user.id}`);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    // Disable Nagle on the underlying socket so each SSE chunk (often 1–10
    // chars per LLM token) is sent as its own TCP packet. Without this, the
    // kernel coalesces small writes for ~200ms and the client renders the
    // whole reply in one burst at the end. Express's `res.flush()` is a
    // no-op here (no compression middleware), so socket-level fix is needed.
    res.socket?.setNoDelay(true);

    try {
      const userContext = {
        userId: user.id,
        userEmail: (user as RequestUser & { email?: string }).email ?? 'unknown@example.com',
        organizationId: user.organizationId,
        role: user.role,
        permissions: user.permissions,
      };

      const generator = this.taskAiService.streamTaskListChat(parsed, userContext);

      for await (const event of generator) {
        const data = JSON.stringify(event);
        res.write(`data: ${data}\n\n`);

        const resWithFlush = res as Response & { flush?: () => void };
        if (typeof resWithFlush.flush === 'function') {
          resWithFlush.flush();
        }

        if (event.type === 'error' || event.type === 'done') {
          break;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Task-list chat stream error: ${message}`);
      res.write(`data: ${JSON.stringify({ type: 'error', error: message })}\n\n`);
    } finally {
      res.end();
    }
  }

  /**
   * Get persisted task-list chat messages.
   * GET /tasks/ai/messages
   */
  @Get('ai/messages')
  async getTaskListMessages(@CurrentUser() user: RequestUser) {
    this.logger.log(`Task-list messages request: user=${user.id}`);
    const messages = await this.taskAiService.getTaskListMessages(user.id);
    return { messages };
  }

  /**
   * Confirm or cancel a pending task action.
   * POST /tasks/ai/confirm-action
   */
  @Post('ai/confirm-action')
  async confirmAction(
    @CurrentUser() user: RequestUser,
    @Req() request: Request,
    @Body() body: {
      pendingId: string;
      confirmed: boolean;
      modifications?: Record<string, unknown>;
    },
  ) {
    const requestId = this.getRequestId(request);
    this.logger.log(
      `Task confirm-action [${requestId}]: pendingId=${body.pendingId}, confirmed=${
        body.confirmed
      }, user=${user.id}, modifications=${JSON.stringify(
        this.summarizeModifications(body.modifications),
      )}`,
    );

    const userContext = {
      userId: user.id,
      userEmail: (user as RequestUser & { email?: string }).email ?? 'unknown@example.com',
      organizationId: user.organizationId,
      role: user.role,
      permissions: user.permissions,
    };

    return this.taskAiService.confirmAction(
      userContext,
      body.pendingId,
      body.confirmed,
      body.modifications,
    );
  }

  private getRequestId(request: Request): string {
    const incoming = request.headers['x-request-id'];
    return typeof incoming === 'string' && incoming.trim().length > 0 ? incoming : 'missing';
  }

  private summarizeModifications(modifications?: Record<string, unknown>) {
    if (!modifications) return { keys: [] };
    return {
      keys: Object.keys(modifications),
      hasTitle: typeof modifications.title === 'string' && modifications.title.trim().length > 0,
      titleLength: typeof modifications.title === 'string' ? modifications.title.length : undefined,
      hasDescription:
        typeof modifications.description === 'string' && modifications.description.length > 0,
      priority: modifications.priority,
      dueDate: modifications.dueDate,
      projectId: modifications.projectId,
      hasAssigneeExternalId:
        typeof modifications.assigneeExternalId === 'string' &&
        modifications.assigneeExternalId.length > 0,
      taskCount: Array.isArray(modifications.tasks) ? modifications.tasks.length : undefined,
    };
  }

  /**
   * Stream a chat response scoped to a task.
   * POST /tasks/:taskId/ai/stream  (SSE)
   */
  @Post(':taskId/ai/stream')
  async streamChat(
    @CurrentUser() user: RequestUser,
    @Param('taskId') taskId: string,
    @Body(new ZodValidationPipe(TaskChatBodySchema))
    body: TaskChatBody,
    @Res() res: Response,
  ): Promise<void> {
    const parsed = { ...body, taskId };

    this.logger.log(
      `Task chat stream: task=${taskId}, provider=${parsed.providerType}, user=${user.id}`,
    );

    // SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    // Disable Nagle on the underlying socket so each SSE chunk (often 1–10
    // chars per LLM token) is sent as its own TCP packet. Without this, the
    // kernel coalesces small writes for ~200ms and the client renders the
    // whole reply in one burst at the end. Express's `res.flush()` is a
    // no-op here (no compression middleware), so socket-level fix is needed.
    res.socket?.setNoDelay(true);

    try {
      const userContext = {
        userId: user.id,
        userEmail: (user as RequestUser & { email?: string }).email ?? 'unknown@example.com',
        organizationId: user.organizationId,
        role: user.role,
        permissions: user.permissions,
      };

      // The client hanging up (Stop) also stops a file that is being made.
      const aborter = new AbortController();
      res.on('close', () => aborter.abort());
      const generator = this.taskAiService.streamChat(parsed, userContext, aborter.signal);

      for await (const event of generator) {
        const data = JSON.stringify(event);
        res.write(`data: ${data}\n\n`);

        const resWithFlush = res as Response & { flush?: () => void };
        if (typeof resWithFlush.flush === 'function') {
          resWithFlush.flush();
        }

        if (event.type === 'error' || event.type === 'done') {
          break;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Task chat stream error: ${message}`);
      res.write(`data: ${JSON.stringify({ type: 'error', error: message })}\n\n`);
    } finally {
      res.end();
    }
  }
}
