import { ServiceUnavailableException } from '@nestjs/common';
import {
  isTransientDbConnectionError,
  runDbWithTransientRetry,
} from './db-transient-retry';

describe('db-transient-retry', () => {
  describe('isTransientDbConnectionError', () => {
    it('does not treat a bare drizzle "Failed query" error as transient', () => {
      expect(
        isTransientDbConnectionError(
          new Error('Failed query: select "id" from "task_suggestions"'),
        ),
      ).toBe(false);
    });

    it('detects a "Failed query" error whose cause chain has a connection code', () => {
      const error = new Error('Failed query: select "id" from "task_suggestions"');
      (error as Error & { cause: Error }).cause = Object.assign(
        new Error('terminating connection due to administrator command'),
        { code: '57P01' },
      );

      expect(isTransientDbConnectionError(error)).toBe(true);
    });

    it('detects postgres connection reset codes in the cause chain', () => {
      const error = new Error('query failed');
      (error as Error & { cause: Error }).cause = Object.assign(new Error('connection reset'), {
        code: 'ECONNRESET',
      });

      expect(isTransientDbConnectionError(error)).toBe(true);
    });

    it('returns false for unrelated errors', () => {
      expect(isTransientDbConnectionError(new Error('Suggestion not found'))).toBe(false);
    });
  });

  describe('runDbWithTransientRetry', () => {
    it('retries once and returns the second successful result', async () => {
      const operation = jest
        .fn()
        .mockRejectedValueOnce(
          Object.assign(new Error('connection terminated unexpectedly'), { code: '08006' }),
        )
        .mockResolvedValueOnce('ok');

      await expect(
        runDbWithTransientRetry('load suggestion', operation, {
          throwServiceUnavailableOnPersistentFailure: false,
        }),
      ).resolves.toBe('ok');

      expect(operation).toHaveBeenCalledTimes(2);
    });

    it('throws ServiceUnavailableException when retry still fails transiently', async () => {
      const operation = jest
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('connection terminated unexpectedly'), { code: '08006' }),
        );

      await expect(runDbWithTransientRetry('load suggestion', operation)).rejects.toMatchObject({
        message: 'Database is temporarily unavailable. Please try again in a moment.',
      });
      expect(operation).toHaveBeenCalledTimes(2);
    });

    it('does not retry non-transient errors', async () => {
      const operation = jest.fn().mockRejectedValue(new Error('permission denied'));

      await expect(
        runDbWithTransientRetry('load suggestion', operation),
      ).rejects.toThrow('permission denied');
      expect(operation).toHaveBeenCalledTimes(1);
    });
  });
});
