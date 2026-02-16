import { Global, Module } from '@nestjs/common';
import { RedisModule } from '../redis/redis.module';
import { ContextPublisherService } from './context-publisher.service';

@Global()
@Module({
  imports: [RedisModule],
  providers: [ContextPublisherService],
  exports: [ContextPublisherService],
})
export class ContextGraphModule {}
