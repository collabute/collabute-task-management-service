import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database';
import { TaskProviderFactoryService } from './provider-factory.service';

@Module({
  imports: [DatabaseModule],
  providers: [TaskProviderFactoryService],
  exports: [TaskProviderFactoryService],
})
export class ProvidersModule {}
