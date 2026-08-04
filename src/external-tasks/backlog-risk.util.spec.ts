import { normalizeBacklogRiskActivityAt } from './backlog-risk.util';

describe('normalizeBacklogRiskActivityAt', () => {
  const fallback = new Date('2026-06-24T00:00:00.000Z');

  it('normalizes PostgreSQL timestamp strings returned by computed SQL expressions', () => {
    expect(normalizeBacklogRiskActivityAt('2026-05-01 12:30:00+00', fallback)).toEqual(
      new Date('2026-05-01T12:30:00.000Z'),
    );
  });

  it('preserves Date values', () => {
    const activityAt = new Date('2026-05-02T09:00:00.000Z');

    expect(normalizeBacklogRiskActivityAt(activityAt, fallback)).toBe(activityAt);
  });

  it('uses the stale cutoff for an invalid database value instead of failing the request', () => {
    expect(normalizeBacklogRiskActivityAt('not-a-date', fallback)).toBe(fallback);
  });
});
