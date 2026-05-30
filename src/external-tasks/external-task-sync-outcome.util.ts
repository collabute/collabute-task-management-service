export function shouldPersistSyncSuccess(errors: readonly string[]): boolean {
  return errors.length === 0;
}

export function summarizeSyncErrors(errors: readonly string[]): string {
  return `Sync completed with ${errors.length} error(s): ${errors[0] ?? 'Unknown error'}`;
}
