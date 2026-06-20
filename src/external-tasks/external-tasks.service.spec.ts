import {
  disconnectedExternalTaskSyncStatus,
  mapConnectionToExternalTaskSyncStatus,
  type ExternalTaskSyncStatus,
} from './external-task-sync-status.util';

describe('ExternalTasksService sync status mapping', () => {
  const mockConnection = {
    syncInProgress: true,
    syncStartedAt: new Date('2026-05-30T10:00:00.000Z'),
    lastSyncSucceededAt: new Date('2026-05-29T10:00:00.000Z'),
    lastSyncError: null,
    syncEnabled: true,
    providerType: 'LINEAR' as const,
  };

  it('maps connection fields to ExternalTaskSyncStatus', () => {
    const status: ExternalTaskSyncStatus =
      mapConnectionToExternalTaskSyncStatus(mockConnection);

    expect(status).toEqual({
      inProgress: true,
      syncStartedAt: '2026-05-30T10:00:00.000Z',
      lastSyncedAt: '2026-05-29T10:00:00.000Z',
      lastSyncError: null,
      syncEnabled: true,
      providerType: 'LINEAR',
    });
  });

  it('returns disabled status when no connection exists', () => {
    const status = disconnectedExternalTaskSyncStatus('LINEAR' as never);

    expect(status.inProgress).toBe(false);
    expect(status.syncEnabled).toBe(false);
    expect(status.lastSyncedAt).toBeNull();
  });
});
