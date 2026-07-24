export function normalizeBacklogRiskActivityAt(value: unknown, fallback: Date): Date {
  const parsed = value instanceof Date ? value : new Date(String(value));

  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}
