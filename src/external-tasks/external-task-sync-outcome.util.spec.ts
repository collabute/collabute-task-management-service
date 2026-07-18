import {
  describeSyncTaskError,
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

/**
 * Drizzle wraps write failures in DrizzleQueryError whose .message is
 * "Failed query: <full SQL>" — the real Postgres reason lives in .cause.
 * Persisted sync errors surface verbatim in the desktop UI, so the stored
 * message must be human-readable and never contain SQL; the technical
 * detail belongs in server logs only.
 */
describe('describeSyncTaskError', () => {
  const drizzleError = (causeMessage: string, code?: string) =>
    Object.assign(
      new Error(
        'Failed query: insert into "external_tasks" ("id", "provider_type", "connection_id", "external_id", …) values (…)',
      ),
      {
        cause: Object.assign(new Error(causeMessage), code ? { code } : {}),
      },
    );

  it('maps duplicate-key violations to a human message without SQL', () => {
    const { userMessage } = describeSyncTaskError(
      drizzleError(
        'duplicate key value violates unique constraint "external_tasks_connection_external_id"',
        '23505',
      ),
    );

    expect(userMessage).toBe('duplicate entry (concurrent write)');
    expect(userMessage).not.toContain('insert into');
  });

  it('maps not-null violations to a human message', () => {
    const { userMessage } = describeSyncTaskError(
      drizzleError(
        'null value in column "title" of relation "external_tasks" violates not-null constraint',
        '23502',
      ),
    );

    expect(userMessage).toBe('missing required field');
  });

  it('falls back to a generic database message for other query failures — never leaks SQL', () => {
    const { userMessage } = describeSyncTaskError(
      drizzleError('value too long for type character varying(255)', '22001'),
    );

    expect(userMessage).toBe('database write failed');
    expect(userMessage).not.toContain('insert into');
  });

  it('treats a "Failed query:" message without a cause as a database failure', () => {
    const { userMessage } = describeSyncTaskError(
      new Error('Failed query: insert into "external_tasks" (…)'),
    );

    expect(userMessage).toBe('database write failed');
    expect(userMessage).not.toContain('insert into');
  });

  it('passes provider errors through so actionable messages stay visible', () => {
    const { userMessage } = describeSyncTaskError(
      new Error('Linear API rate limit exceeded, retry after 30s'),
    );

    expect(userMessage).toBe('Linear API rate limit exceeded, retry after 30s');
  });

  it('caps pass-through messages at 200 characters', () => {
    const { userMessage } = describeSyncTaskError(new Error('x'.repeat(500)));

    expect(userMessage.length).toBeLessThanOrEqual(200);
  });

  it('keeps the full technical detail (wrapper + cause) for server logs', () => {
    const { logDetail } = describeSyncTaskError(
      drizzleError(
        'duplicate key value violates unique constraint "external_tasks_connection_external_id"',
        '23505',
      ),
    );

    expect(logDetail).toContain('Failed query:');
    expect(logDetail).toContain('duplicate key value violates unique constraint');
  });

  it('does not mislabel network errors that carry a cause as database failures', () => {
    const networkError = Object.assign(new Error('fetch failed'), {
      cause: Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), {
        code: 'ECONNREFUSED',
      }),
    });

    const { userMessage, logDetail } = describeSyncTaskError(networkError);

    expect(userMessage).toBe('fetch failed');
    expect(logDetail).toContain('ECONNREFUSED');
  });

  it('handles non-Error values', () => {
    expect(describeSyncTaskError('boom').userMessage).toBe('Unknown error');
    expect(describeSyncTaskError(undefined).userMessage).toBe('Unknown error');
  });
});
