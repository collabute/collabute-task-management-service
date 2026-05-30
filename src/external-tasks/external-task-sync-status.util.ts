import type { TaskProviderType } from '../providers/types';

export interface ExternalTaskSyncStatus {
  inProgress: boolean;
  syncStartedAt: string | null;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  syncEnabled: boolean;
  providerType: TaskProviderType;
}

export interface SyncStatusConnection {
  syncInProgress: boolean;
  syncStartedAt: Date | null;
  lastSyncSucceededAt: Date | null;
  lastSyncError: string | null;
  syncEnabled: boolean;
  providerType: string;
}

export function disconnectedExternalTaskSyncStatus(
  providerType: TaskProviderType,
): ExternalTaskSyncStatus {
  return {
    inProgress: false,
    syncStartedAt: null,
    lastSyncedAt: null,
    lastSyncError: null,
    syncEnabled: false,
    providerType,
  };
}

export function mapConnectionToExternalTaskSyncStatus(
  connection: SyncStatusConnection,
): ExternalTaskSyncStatus {
  return {
    inProgress: connection.syncInProgress,
    syncStartedAt: connection.syncStartedAt?.toISOString() ?? null,
    lastSyncedAt: connection.lastSyncSucceededAt?.toISOString() ?? null,
    lastSyncError: connection.lastSyncError ?? null,
    syncEnabled: connection.syncEnabled,
    providerType: connection.providerType as TaskProviderType,
  };
}
