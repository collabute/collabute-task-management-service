import { isStaleForFullSync } from './external-task-reconciliation.util';

describe('isStaleForFullSync', () => {
  const now = Date.parse('2026-05-30T12:00:00.000Z');
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(now);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('returns true when never synced', () => {
    expect(isStaleForFullSync(null)).toBe(true);
  });

  it('returns true when last success is older than 7 days', () => {
    const stale = new Date(now - sevenDaysMs - 1);
    expect(isStaleForFullSync(stale)).toBe(true);
  });

  it('returns false when last success is within 7 days', () => {
    const fresh = new Date(now - sevenDaysMs + 60_000);
    expect(isStaleForFullSync(fresh)).toBe(false);
  });
});
