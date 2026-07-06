// Jest stand-in for @paralleldrive/cuid2, which ships ESM-only and cannot be
// parsed by the CJS ts-jest transform. This repo's schema code only uses
// createId() and init() (see src/database/schema/utils.ts and
// src/database/schema/suggestions.ts) as column default generators; tests
// never rely on real cuid semantics.
import { randomBytes } from 'node:crypto';

export const createId = (): string => `test${randomBytes(12).toString('hex')}`;

export const init = (): (() => string) => createId;

export const getConstants = (): Record<string, unknown> => ({});

export const isCuid = (value: string): boolean =>
  typeof value === 'string' && value.length > 0;
