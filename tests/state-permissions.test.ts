import { describe, it, expect, vi, afterEach } from 'vitest';
import { join } from 'path';
import { tmpdir } from 'os';

const mockState = vi.hoisted(() => ({
  readFileError: null as NodeJS.ErrnoException | null,
  openError: null as NodeJS.ErrnoException | null,
  renameErrors: [] as NodeJS.ErrnoException[],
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
    rename: ((...args: Parameters<typeof actual.rename>) => {
      const nextErr = mockState.renameErrors.shift();
      if (nextErr) {
        return Promise.reject(nextErr);
      }
      return actual.rename(...args);
    }) as typeof actual.rename,
  };
});

import { mkdtemp, rm, readFile as actualReadFile } from 'fs/promises';
import { readState } from '../src/state.js';
import { readBudget } from '../src/budget-store.js';
import { withFileLock, atomicWriteFile } from '../src/fs-utils.js';

function makeErrno(code: 'EACCES' | 'EPERM' | 'EBUSY'): NodeJS.ErrnoException {
  const err = new Error(`simulated ${code}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe('permission error surfacing (EACCES / EPERM)', () => {
  afterEach(() => {
    mockState.readFileError = null;
    mockState.openError = null;
    mockState.renameErrors = [];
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

  it('atomicWriteFile retries transient EPERM/EBUSY rename contention and succeeds', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'guardian-rename-retry-'));
    const target = join(dir, 'state.json');
    try {
      mockState.renameErrors = [makeErrno('EPERM'), makeErrno('EBUSY')];
      await atomicWriteFile(target, '{"ok":true}');
      const raw = await actualReadFile(target, 'utf-8');
      expect(raw).toBe('{"ok":true}');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
