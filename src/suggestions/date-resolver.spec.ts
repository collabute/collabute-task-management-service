import { resolveDate } from './date-resolver';

describe('resolveDate fuzzy month phrases', () => {
  const referenceDate = new Date('2026-03-25T09:00:00.000Z');

  it('resolves mid-April 2026 deterministically', () => {
    const resolved = resolveDate('mid-April 2026', { referenceDate });

    expect(resolved).not.toBeNull();
    expect(resolved?.date.getFullYear()).toBe(2026);
    expect(resolved?.date.getMonth()).toBe(3);
    expect(resolved?.date.getDate()).toBe(15);
    expect(resolved?.date.getHours()).toBe(17);
  });

  it('resolves early May 2026 to day 7', () => {
    const resolved = resolveDate('early May 2026', { referenceDate });

    expect(resolved).not.toBeNull();
    expect(resolved?.date.getFullYear()).toBe(2026);
    expect(resolved?.date.getMonth()).toBe(4);
    expect(resolved?.date.getDate()).toBe(7);
  });

  it('resolves late June 2026 to day 24', () => {
    const resolved = resolveDate('late June 2026', { referenceDate });

    expect(resolved).not.toBeNull();
    expect(resolved?.date.getFullYear()).toBe(2026);
    expect(resolved?.date.getMonth()).toBe(5);
    expect(resolved?.date.getDate()).toBe(24);
  });

  it('resolves middle of April without a year to the next future occurrence', () => {
    const resolved = resolveDate('middle of April', { referenceDate });

    expect(resolved).not.toBeNull();
    expect(resolved?.date.getFullYear()).toBe(2026);
    expect(resolved?.date.getMonth()).toBe(3);
    expect(resolved?.date.getDate()).toBe(15);
  });

  it('resolves end of April 2026 to the last day of the month', () => {
    const resolved = resolveDate('end of April 2026', { referenceDate });

    expect(resolved).not.toBeNull();
    expect(resolved?.date.getFullYear()).toBe(2026);
    expect(resolved?.date.getMonth()).toBe(3);
    expect(resolved?.date.getDate()).toBe(30);
  });
});
