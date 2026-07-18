export const PG_UNIQUE_VIOLATION = '23505';

/** Walk an error's cause chain for a Postgres error code (drizzle wraps the driver error). */
export function extractPgErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (typeof current === 'object' && current !== null) {
      const code = (current as { code?: unknown }).code;
      if (typeof code === 'string') return code;
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return undefined;
}

export function isUniqueViolation(error: unknown): boolean {
  return extractPgErrorCode(error) === PG_UNIQUE_VIOLATION;
}
