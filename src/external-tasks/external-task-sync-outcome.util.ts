export function shouldPersistSyncSuccess(errors: readonly string[]): boolean {
  return errors.length === 0;
}

export function summarizeSyncErrors(errors: readonly string[]): string {
  return `Sync completed with ${errors.length} error(s): ${errors[0] ?? 'Unknown error'}`;
}

const USER_MESSAGE_MAX_LENGTH = 200;

const PG_CODE_MESSAGES: Record<string, string> = {
  '23505': 'duplicate entry (concurrent write)',
  '23502': 'missing required field',
  '23503': 'related record missing',
};

export interface SyncTaskErrorDescription {
  /** Human-readable message safe to persist and render in the UI. */
  userMessage: string;
  /** Full technical detail (wrapper + cause) for server logs only. */
  logDetail: string;
}

/**
 * Derive a UI-safe message from a per-task sync failure.
 *
 * Drizzle wraps write failures in DrizzleQueryError whose .message is
 * "Failed query: <full SQL>" with the actual Postgres error in .cause —
 * persisting that raw message leaks SQL into the settings dialog. Database
 * failures map to short human phrases; provider/API errors pass through
 * (truncated) since those are actionable for the user.
 */
export function describeSyncTaskError(error: unknown): SyncTaskErrorDescription {
  if (!(error instanceof Error)) {
    return { userMessage: 'Unknown error', logDetail: String(error) };
  }

  const cause = error.cause instanceof Error ? error.cause : undefined;
  const logDetail = cause ? `${error.message} — cause: ${cause.message}` : error.message;

  const code = (cause as { code?: unknown } | undefined)?.code;
  const pgMapped = typeof code === 'string' ? PG_CODE_MESSAGES[code] : undefined;
  const isQueryFailure = error.message.startsWith('Failed query:');
  if (isQueryFailure || pgMapped) {
    return { userMessage: pgMapped ?? 'database write failed', logDetail };
  }

  return {
    userMessage: error.message.slice(0, USER_MESSAGE_MAX_LENGTH) || 'Unknown error',
    logDetail,
  };
}
