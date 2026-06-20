const STALE_FULL_SYNC_DAYS = 7;

export function isStaleForFullSync(lastSyncSucceededAt: Date | null): boolean {
  if (!lastSyncSucceededAt) return true;
  const staleMs = STALE_FULL_SYNC_DAYS * 24 * 60 * 60 * 1000;
  return Date.now() - lastSyncSucceededAt.getTime() > staleMs;
}
