import {
  shouldPersistSyncSuccess,
  summarizeSyncErrors,
} from './external-task-sync-outcome.util';

describe('external task sync outcome', () => {
  it('persists success only when there are no errors', () => {
    expect(shouldPersistSyncSuccess([])).toBe(true);
    expect(shouldPersistSyncSuccess(['Task COL-1: failed'])).toBe(false);
  });

  it('summarizes partial sync failures', () => {
    expect(summarizeSyncErrors(['Task COL-1: failed', 'Task COL-2: failed'])).toBe(
      'Sync completed with 2 error(s): Task COL-1: failed',
    );
  });
});
