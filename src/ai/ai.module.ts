import { Module } from '@nestjs/common';
import { VercelAiService } from './vercel-ai.service';
import { LangfuseService } from './langfuse.service';

@Module({
  providers: [VercelAiService, LangfuseService],
  exports: [VercelAiService, LangfuseService],
})
export class AiModule {}
