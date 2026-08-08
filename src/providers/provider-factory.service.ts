import { Injectable, Logger } from '@nestjs/common';
import { DrizzleService } from '../database';
import {
  TaskProvider,
  TaskProviderFactory as ITaskProviderFactory,
  TaskProviderType,
  ProviderConnectionConfig,
} from './types';
import { LinearTaskProvider } from './linear';
import { JiraTaskProvider } from './jira';
import { CollabuteTaskProvider } from './collabute';

@Injectable()
export class TaskProviderFactoryService implements ITaskProviderFactory {
  private readonly logger = new Logger(TaskProviderFactoryService.name);
  private readonly providers = new Map<string, TaskProvider>();

  private readonly supportedProviders: Set<TaskProviderType> = new Set([
    'LINEAR',
    'JIRA',
    'COLLABUTE',
  ]);

  constructor(private readonly drizzle: DrizzleService) {}

  private getCacheKey(organizationId: string, providerType: TaskProviderType): string {
    return `${organizationId}:${providerType}`;
  }

  async getProvider(
    providerType: TaskProviderType,
    config: ProviderConnectionConfig,
  ): Promise<TaskProvider> {
    if (providerType === 'LINEAR' || providerType === 'JIRA') {
      return this.createProvider(providerType, config);
    }

    const cacheKey = this.getCacheKey(config.organizationId, providerType);
    const cached = this.providers.get(cacheKey);
    if (cached) {
      return cached;
    }

    const provider = await this.createProvider(providerType, config);
    this.providers.set(cacheKey, provider);
    this.logger.log(`Created ${providerType} provider for org ${config.organizationId}`);
    return provider;
  }

  isSupported(providerType: TaskProviderType): boolean {
    return this.supportedProviders.has(providerType);
  }

  clearCache(organizationId: string, providerType: TaskProviderType): void {
    const cacheKey = this.getCacheKey(organizationId, providerType);
    this.providers.delete(cacheKey);
    this.logger.log(`Cleared ${providerType} provider cache for org ${organizationId}`);
  }

  private async createProvider(
    providerType: TaskProviderType,
    config: ProviderConnectionConfig,
  ): Promise<TaskProvider> {
    switch (providerType) {
      case 'LINEAR': {
        const provider = new LinearTaskProvider();
        await provider.initialize(config);
        return provider;
      }

      case 'JIRA': {
        const jiraProvider = new JiraTaskProvider();
        await jiraProvider.initialize(config);
        if (config.providerWorkspaceId) {
          jiraProvider.setCloudId(config.providerWorkspaceId);
        }
        return jiraProvider;
      }

      case 'COLLABUTE': {
        const provider = new CollabuteTaskProvider(this.drizzle);
        await provider.initialize(config);
        return provider;
      }

      case 'ASANA':
        throw new Error('ASANA provider not yet implemented');

      case 'MONDAY':
        throw new Error('MONDAY provider not yet implemented');

      default:
        throw new Error(`Unsupported provider type: ${providerType}`);
    }
  }
}
