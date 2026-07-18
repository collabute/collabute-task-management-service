jest.mock('../inngest.client', () => ({
  inngest: {
    createFunction: jest.fn((config: unknown) => ({ config })),
  },
}));

import { inngest } from '../inngest.client';
import { createExternalTaskSyncFunction } from './external-task-sync.function';
import { createExternalTaskSyncDebouncedFunction } from './external-task-sync-debounced.function';

/**
 * Inngest concurrency limits are scoped PER FUNCTION by default, so
 * external-task-sync (limit 1/org) and external-task-sync-debounced
 * (webhook-triggered) could run simultaneously for the same org — which
 * produced concurrent syncFromProvider runs racing on external_tasks inserts
 * (the COL-501 duplicate-key failure). Both functions must share one
 * env-scoped concurrency pool keyed by org.
 */
describe('external task sync concurrency sharing', () => {
  function getConfig(fn: unknown): {
    concurrency?: { scope?: string; key?: string; limit?: number };
  } {
    return (fn as { config: { concurrency?: { scope?: string; key?: string; limit?: number } } })
      .config;
  }

  beforeEach(() => {
    (inngest.createFunction as jest.Mock).mockClear();
  });

  it('both sync functions declare the same env-scoped, org-keyed concurrency pool', () => {
    const syncFn = createExternalTaskSyncFunction({} as never, {} as never);
    const debouncedFn = createExternalTaskSyncDebouncedFunction({} as never, {} as never);

    const syncConcurrency = getConfig(syncFn).concurrency;
    const debouncedConcurrency = getConfig(debouncedFn).concurrency;

    expect(syncConcurrency).toBeDefined();
    expect(debouncedConcurrency).toBeDefined();

    // Shared pool: same scope, same key expression, limit 1
    expect(syncConcurrency?.scope).toBe('env');
    expect(debouncedConcurrency?.scope).toBe('env');
    expect(syncConcurrency?.limit).toBe(1);
    expect(debouncedConcurrency?.limit).toBe(1);
    expect(syncConcurrency?.key).toBe(debouncedConcurrency?.key);
    expect(syncConcurrency?.key).toContain('event.data.organizationId');
  });
});
