import { Logger, ServiceUnavailableException } from '@nestjs/common';

export const DB_TRANSIENT_RETRY_DELAY_MS = 150;

const TRANSIENT_DB_USER_MESSAGE =
  'Database is temporarily unavailable. Please try again in a moment.';

export function isTransientDbConnectionError(error: unknown): boolean {
  if (error instanceof Error && /^Failed query:/i.test(error.message)) {
    return true;
  }

  const visited = new Set<unknown>();
  let current: unknown = error;

  while (current && typeof current === 'object' && !visited.has(current)) {
    visited.add(current);
    const candidate = current as {
      code?: unknown;
      errno?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    const code = typeof candidate.code === 'string' ? candidate.code : undefined;
    const errno = typeof candidate.errno === 'string' ? candidate.errno : undefined;
    const message = typeof candidate.message === 'string' ? candidate.message : '';

    if (
      code === 'ECONNRESET' ||
      code === 'ETIMEDOUT' ||
      code === '57P01' ||
      code === '57P02' ||
      code === '57P03' ||
      code === '08003' ||
      code === '08006' ||
      errno === 'ECONNRESET' ||
      errno === 'ETIMEDOUT' ||
      /connection terminated unexpectedly/i.test(message) ||
      /terminating connection/i.test(message) ||
      /connection reset/i.test(message) ||
      /^Failed query:/i.test(message)
    ) {
      return true;
    }

    current = candidate.cause;
  }

  return false;
}

export function getDbErrorMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

export async function delayMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runDbWithTransientRetry<T>(
  operationName: string,
  operation: () => Promise<T>,
  options?: {
    logger?: Logger;
    retryDelayMs?: number;
    throwServiceUnavailableOnPersistentFailure?: boolean;
  },
): Promise<T> {
  const retryDelayMs = options?.retryDelayMs ?? DB_TRANSIENT_RETRY_DELAY_MS;
  const throwServiceUnavailable = options?.throwServiceUnavailableOnPersistentFailure ?? true;

  try {
    return await operation();
  } catch (error) {
    if (!isTransientDbConnectionError(error)) {
      throw error;
    }

    options?.logger?.warn(
      `Transient database failure during ${operationName}; retrying once: ${getDbErrorMessage(error)}`,
    );
    await delayMs(retryDelayMs);

    try {
      return await operation();
    } catch (retryError) {
      if (
        throwServiceUnavailable &&
        isTransientDbConnectionError(retryError)
      ) {
        throw new ServiceUnavailableException(TRANSIENT_DB_USER_MESSAGE);
      }

      throw retryError;
    }
  }
}
