import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database';
import { TaskProviderFactoryService } from './provider-factory.service';
import { CollabuteTaskProvider } from './collabute';

@Module({
  imports: [DatabaseModule],
  providers: [TaskProviderFactoryService, CollabuteTaskProvider],
  exports: [TaskProviderFactoryService, CollabuteTaskProvider],
})
export class ProvidersModule {}
