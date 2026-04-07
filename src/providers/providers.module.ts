import { Module } from '@nestjs/common';
import { TaskProviderFactoryService } from './provider-factory.service';
import { LinearTaskProvider } from './linear';
import { JiraTaskProvider } from './jira';

@Module({
  providers: [TaskProviderFactoryService, LinearTaskProvider, JiraTaskProvider],
  exports: [TaskProviderFactoryService, LinearTaskProvider, JiraTaskProvider],
})
export class ProvidersModule {}
