import { describe, it, expect, vi, afterEach } from 'vitest';
import { join } from 'path';
import { tmpdir } from 'os';

const mockState = vi.hoisted(() => ({
  readFileError: null as NodeJS.ErrnoException | null,
  openError: null as NodeJS.ErrnoException | null,
}));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    readFile: ((...args: Parameters<typeof actual.readFile>) => {
      if (mockState.readFileError) {
        return Promise.reject(mockState.readFileError);
      }
      return actual.readFile(...args);
    }) as typeof actual.readFile,
    open: ((...args: Parameters<typeof actual.open>) => {
      if (mockState.openError) {
        return Promise.reject(mockState.openError);
      }
      return actual.open(...args);
    }) as typeof actual.open,
  };
});

import { readState } from '../src/state.js';
import { readBudget } from '../src/budget-store.js';
import { withFileLock } from '../src/fs-utils.js';

function makeErrno(code: 'EACCES' | 'EPERM'): NodeJS.ErrnoException {
  const err = new Error(`simulated ${code}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe('permission error surfacing (EACCES / EPERM)', () => {
  afterEach(() => {
    mockState.readFileError = null;
    mockState.openError = null;
  });

  for (const code of ['EACCES', 'EPERM'] as const) {
    it(`readState surfaces ${code} as STATE_READ_FAILED instead of returning null`, async () => {
      mockState.readFileError = makeErrno(code);
      await expect(
        readState({ statePath: join(tmpdir(), 'guardian-perm-state.json') }),
      ).rejects.toMatchObject({
        name: 'GuardianError',
        code: 'STATE_READ_FAILED',
      });
    });

    it(`readBudget surfaces ${code} as BUDGET_READ_FAILED instead of returning null`, async () => {
      mockState.readFileError = makeErrno(code);
      await expect(
        readBudget(join(tmpdir(), 'guardian-perm-budget.json')),
      ).rejects.toMatchObject({
        name: 'GuardianError',
        code: 'BUDGET_READ_FAILED',
      });
    });

    it(`withFileLock immediately propagates ${code} without spinning to timeout`, async () => {
      mockState.openError = makeErrno(code);
      await expect(
        withFileLock(
          join(tmpdir(), 'guardian-perm-lock.json'),
          async () => 'never',
          { timeoutMs: 5000 },
        ),
      ).rejects.toMatchObject({ code });
    });
  }
});
