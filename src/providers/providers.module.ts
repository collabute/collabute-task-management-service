import { Module } from '@nestjs/common';
import { TaskProviderFactoryService } from './provider-factory.service';
import { LinearTaskProvider } from './linear';

@Module({
  providers: [TaskProviderFactoryService, LinearTaskProvider],
  exports: [TaskProviderFactoryService, LinearTaskProvider],
})
export class ProvidersModule {}
