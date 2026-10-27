import { Module } from '@nestjs/common';
import { TaskAiController } from './task-ai.controller';
import { TaskAiService } from './task-ai.service';
import { CommonModule } from '../common';
import { AiModule } from '../ai/ai.module';
import { ExternalTasksModule } from '../external-tasks';
import { RedisModule } from '../redis';
import { GatewayMemoryClient } from '../common/clients/gateway-memory.client';
import { McpToolBridgeClient } from '../common/clients/mcp-tool-bridge.client';
import { WebSearchClient } from '../common/clients/web-search.client';
import { ChatArtifactsClient } from '../common/clients/chat-artifacts.client';

@Module({
  imports: [CommonModule, AiModule, ExternalTasksModule, RedisModule],
  controllers: [TaskAiController],
  providers: [
    TaskAiService,
    GatewayMemoryClient,
    McpToolBridgeClient,
    WebSearchClient,
    ChatArtifactsClient,
  ],
  exports: [TaskAiService],
})
export class TaskAiModule {}
