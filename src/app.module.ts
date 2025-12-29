import { Module } from '@nestjs/common';
import { ConfigModule } from './config';
import { DatabaseModule } from './database';
import { CommonModule } from './common';
import { RedisModule } from './redis';
import { InngestModule } from './inngest';
import { LinearModule } from './linear';
import { AppController } from './app.controller';

@Module({
  imports: [ConfigModule, DatabaseModule, CommonModule, RedisModule, InngestModule, LinearModule],
  controllers: [AppController],
})
export class AppModule {}
