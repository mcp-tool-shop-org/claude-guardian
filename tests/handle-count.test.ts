import { describe, it, expect, vi } from 'vitest';
import { promisify } from 'util';
import * as childProcess from 'child_process';
import {
  getHandleCount,
  getHandleCounts,
  parseWindowsHandleCounts,
  parseMacOSLsofOutput,
} from '../src/handle-count.js';

const mockState = vi.hoisted(() => ({
  calls: [] as Array<{ file: string; args: readonly string[] }>,
  nextStdout: null as string | null,
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const realAsync = promisify(actual.execFile);
  const wrapped = Object.assign(
    vi.fn(actual.execFile),
    {
      [promisify.custom]: async (
        file: string,
        args: readonly string[] = [],
        opts?: childProcess.ExecFileOptions,
      ) => {
        mockState.calls.push({ file, args });
        if (mockState.nextStdout !== null) {
          const out = mockState.nextStdout;
          mockState.nextStdout = null;
          return { stdout: out, stderr: '' };
        }
        return realAsync(file, args as string[], opts ?? {});
      },
    },
  );
  return {
    ...actual,
    execFile: wrapped,
  };
});

describe('handle-count', () => {
  it('returns a result for the current process PID', async () => {
    const result = await getHandleCount(process.pid);
    expect(result.pid).toBe(process.pid);
    // On Windows this should succeed; on other platforms it depends
    if (result.count !== null) {
      expect(typeof result.count).toBe('number');
      expect(result.count).toBeGreaterThan(0);
      expect(result.error).toBeNull();
    } else {
      expect(typeof result.error).toBe('string');
    }
  });

  it('returns null count for non-existent PID', async () => {
    const result = await getHandleCount(999999);
    expect(result.pid).toBe(999999);
    expect(result.count).toBeNull();
    expect(result.error).not.toBeNull();
  });

  it('never throws even on invalid PID', async () => {
    // Negative PID — should return null, not throw
    const result = await getHandleCount(-1);
    expect(result.pid).toBe(-1);
    expect(result.count).toBeNull();
    expect(result.error).not.toBeNull();
  });

  it('handles multiple PIDs in a single batch', async () => {
    const results = await getHandleCounts([process.pid, 999999]);
    expect(results).toHaveLength(2);
    expect(results[0].pid).toBe(process.pid);
    expect(results[1].pid).toBe(999999);
    expect(results[1].count).toBeNull();
  });

  it('result has correct pid field', async () => {
    const result = await getHandleCount(12345);
    expect(result.pid).toBe(12345);
  });

  it('returns empty array for no PIDs', async () => {
    const results = await getHandleCounts([]);
    expect(results).toHaveLength(0);
  });

  it('parses batched Windows handle-count JSON with single object, partial errors, and missing PIDs', () => {
    const single = parseWindowsHandleCounts(
      JSON.stringify({ pid: 10, count: 42, error: null }),
      [10],
    );
    expect(single).toEqual([{ pid: 10, count: 42, error: null }]);

    const batch = parseWindowsHandleCounts(
      JSON.stringify([
        { pid: 10, count: 42, error: null },
        { pid: 20, count: null, error: 'Cannot find process' },
      ]),
      [10, 20, 30],
    );
    expect(batch).toEqual([
      { pid: 10, count: 42, error: null },
      { pid: 20, count: null, error: 'Cannot find process' },
      { pid: 30, count: null, error: 'No result returned for PID 30' },
    ]);
  });

  it('parses batched macOS lsof -F pf output for multiple PIDs', () => {
    const lsofOut = [
      'p100',
      'fcwd',
      'ftxt',
      'f0',
      'f1',
      'p200',
      'fcwd',
      'f0',
    ].join('\n');
    const results = parseMacOSLsofOutput(lsofOut, [100, 200, 300]);
    expect(results).toEqual([
      { pid: 100, count: 4, error: null },
      { pid: 200, count: 2, error: null },
      { pid: 300, count: null, error: 'PID 300 not found in lsof output' },
    ]);
  });

  it('spawns exactly 1 batched subprocess for 10 PIDs (and 0 for invalid/empty)', async () => {
    mockState.calls.length = 0;
    mockState.nextStdout = null;
    expect(await getHandleCounts([])).toEqual([]);
    expect(await getHandleCounts([-1, 0, 1.5])).toHaveLength(3);
    expect(mockState.calls).toHaveLength(0);

    if (process.platform === 'win32' || process.platform === 'darwin') {
      const pids = Array.from({ length: 10 }, (_, i) => 5000 + i);
      mockState.nextStdout =
        process.platform === 'win32'
          ? JSON.stringify(pids.map(pid => ({ pid, count: 100, error: null })))
          : pids.map(pid => `p${pid}\nfcwd\nf0`).join('\n');
      const res = await getHandleCounts(pids);
      expect(res).toHaveLength(10);
      expect(res.every(r => r.count === (process.platform === 'win32' ? 100 : 2))).toBe(true);
      expect(mockState.calls).toHaveLength(1);
    }
  });
});
