import { DrizzleService } from '../database';
import { TaskProviderFactoryService } from './provider-factory.service';
import { CollabuteTaskProvider } from './collabute';

describe('TaskProviderFactoryService', () => {
  const drizzle = { db: {} } as DrizzleService;
  const configA = {
    organizationId: 'org-a',
    connectionId: 'conn-a',
    accessToken: 'native',
    providerWorkspaceId: 'org-a',
  };
  const configB = {
    organizationId: 'org-b',
    connectionId: 'conn-b',
    accessToken: 'native',
    providerWorkspaceId: 'org-b',
  };

  it('creates separate Collabute provider instances per organization', async () => {
    const factory = new TaskProviderFactoryService(drizzle);
    const providerA = await factory.getProvider('COLLABUTE', configA);
    const providerB = await factory.getProvider('COLLABUTE', configB);

    expect(providerA).toBeInstanceOf(CollabuteTaskProvider);
    expect(providerB).toBeInstanceOf(CollabuteTaskProvider);
    expect(providerA).not.toBe(providerB);
  });

  it('reuses the cached Collabute provider for the same organization', async () => {
    const factory = new TaskProviderFactoryService(drizzle);
    const first = await factory.getProvider('COLLABUTE', configA);
    const second = await factory.getProvider('COLLABUTE', configA);

    expect(first).toBe(second);
  });
});
