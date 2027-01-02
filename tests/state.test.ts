import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  writeState,
  readState,
  withStateLock,
  isStateFresh,
  emptyState,
  computeAttention,
  MAX_STATE_FUTURE_SKEW_MS,
  type GuardianState,
  type Attention,
} from '../src/state.js';
import { atomicWriteFile, isProcessAlive, withFileLock } from '../src/fs-utils.js';

describe('state', () => {
  describe('emptyState', () => {
    it('creates a valid default state with all fields', () => {
      const state = emptyState();
      expect(state.daemonRunning).toBe(false);
      expect(state.daemonPid).toBeNull();
      expect(state.claudeProcesses).toHaveLength(0);
      expect(state.hangRisk.level).toBe('ok');
      expect(state.recommendedActions).toHaveLength(0);
      // Phase 1 fields
      expect(state.activeIncident).toBeNull();
      expect(state.processAgeSeconds).toBe(0);
      expect(state.compositeQuietSeconds).toBe(0);
      expect(state.activity.cpuActive).toBe(false);
      expect(state.hangRisk.cpuLowSeconds).toBe(0);
      expect(state.hangRisk.graceRemainingSeconds).toBe(0);
      // Phase 2 fields
      expect(state.budgetSummary).toBeNull();
      // Phase 3 fields
      expect(state.attention).toBeDefined();
      expect(state.attention.level).toBe('none');
      expect(state.attention.reason).toBe('All systems healthy');
      expect(state.attention.recommendedActions).toHaveLength(0);
      expect(state.attention.incidentId).toBeNull();
    });
  });

  describe('writeState / readState round-trip', () => {
    it('persists and reads back state with all fields', async () => {
      const state: GuardianState = {
        ...emptyState(),
        daemonRunning: true,
        daemonPid: process.pid,
        diskFreeGB: 80.5,
        claudeLogSizeMB: 150,
        claudeProcesses: [
          { pid: 999, name: 'claude', cpuPercent: 25, memoryMB: 512, uptimeSeconds: 3600 },
        ],
        activity: {
          logLastModifiedSecondsAgo: 5,
          cpuActive: true,
          sources: ['log-mtime', 'cpu'],
        },
        hangRisk: {
          level: 'warn',
          noActivitySeconds: 400,
          cpuLowSeconds: 0,
          cpuHot: false,
          memoryHigh: false,
          diskLow: false,
          graceRemainingSeconds: 0,
          reasons: ['No activity for 400s'],
        },
        recommendedActions: ['doctor'],
        activeIncident: {
          id: 'abc12345',
          startedAt: '2026-01-01T00:00:00.000Z',
          closedAt: null,
          reason: 'No activity for 400s',
          peakLevel: 'warn',
          bundleCaptured: false,
          bundlePath: null,
        },
        processAgeSeconds: 120,
        compositeQuietSeconds: 400,
        budgetSummary: {
          currentCap: 2,
          baseCap: 4,
          slotsInUse: 1,
          slotsAvailable: 1,
          activeLeases: 1,
          capSetByRisk: 'warn',
          okSinceAt: null,
          hysteresisRemainingSeconds: 0,
        },
        attention: {
          level: 'warn',
          since: '2026-01-01T00:00:00.000Z',
          reason: 'Hang risk is elevated',
          recommendedActions: ['Run guardian_nudge'],
          incidentId: 'abc12345',
        },
      };

      await writeState(state);
      const read = await readState();

      expect(read).not.toBeNull();
      expect(read!.daemonRunning).toBe(true);
      expect(read!.daemonPid).toBe(process.pid);
      expect(read!.claudeProcesses).toHaveLength(1);
      expect(read!.hangRisk.level).toBe('warn');
      expect(read!.recommendedActions).toContain('doctor');
      // Phase 1 round-trip
      expect(read!.activeIncident).not.toBeNull();
      expect(read!.activeIncident!.id).toBe('abc12345');
      expect(read!.activeIncident!.peakLevel).toBe('warn');
      expect(read!.processAgeSeconds).toBe(120);
      expect(read!.compositeQuietSeconds).toBe(400);
      expect(read!.activity.cpuActive).toBe(true);
      expect(read!.hangRisk.cpuLowSeconds).toBe(0);
      expect(read!.hangRisk.graceRemainingSeconds).toBe(0);
      // Phase 2 round-trip
      expect(read!.budgetSummary).not.toBeNull();
      expect(read!.budgetSummary!.currentCap).toBe(2);
      expect(read!.budgetSummary!.capSetByRisk).toBe('warn');
      // Phase 3 round-trip
      expect(read!.attention).toBeDefined();
      expect(read!.attention.level).toBe('warn');
      expect(read!.attention.reason).toBe('Hang risk is elevated');
      expect(read!.attention.incidentId).toBe('abc12345');
    });
  });

  describe('computeAttention', () => {
    const okRisk = {
      level: 'ok' as const, noActivitySeconds: 0, cpuLowSeconds: 0,
      cpuHot: false, memoryHigh: false, diskLow: false,
      graceRemainingSeconds: 0, reasons: [],
    };
    const warnRisk = {
      ...okRisk, level: 'warn' as const, noActivitySeconds: 350,
      reasons: ['No activity for 350s'],
    };
    const criticalRisk = {
      ...okRisk, level: 'critical' as const, noActivitySeconds: 900,
      reasons: ['No activity for 900s'],
    };
    const diskLowRisk = {
      ...okRisk, level: 'warn' as const, diskLow: true,
      reasons: ['Disk free: 3GB'],
    };

    it('returns none when everything is ok', () => {
      const attn = computeAttention(okRisk, null, null);
      expect(attn.level).toBe('none');
      expect(attn.reason).toBe('All systems healthy');
      expect(attn.recommendedActions).toHaveLength(0);
      expect(attn.incidentId).toBeNull();
    });

    it('returns warn when hang risk is warn', () => {
      const attn = computeAttention(warnRisk, null, null);
      expect(attn.level).toBe('warn');
      expect(attn.reason).toContain('Hang risk is elevated');
      expect(attn.recommendedActions.length).toBeGreaterThan(0);
    });

    it('returns critical when hang risk is critical', () => {
      const attn = computeAttention(criticalRisk, null, null);
      expect(attn.level).toBe('critical');
      expect(attn.reason).toContain('critical');
      expect(attn.recommendedActions).toContain('Run guardian_nudge to capture diagnostics');
    });

    it('returns warn when disk is low', () => {
      const attn = computeAttention(diskLowRisk, null, null);
      expect(attn.level).toBe('warn');
      expect(attn.reason).toContain('Disk space is low');
    });

    it('returns info when budget cap is reduced', () => {
      const budget = {
        currentCap: 2, baseCap: 4, slotsInUse: 0, slotsAvailable: 2,
        activeLeases: 0, capSetByRisk: 'warn' as const,
        okSinceAt: null, hysteresisRemainingSeconds: 30,
      };
      const attn = computeAttention(okRisk, budget, null);
      expect(attn.level).toBe('info');
      expect(attn.reason).toContain('Budget cap reduced');
    });

    it('returns info with incidentId when incident is active and risk is ok', () => {
      const incident = {
        id: 'test123', startedAt: new Date().toISOString(), closedAt: null,
        reason: 'test', peakLevel: 'warn' as const,
        bundleCaptured: false, bundlePath: null,
      };
      const attn = computeAttention(okRisk, null, incident);
      expect(attn.level).toBe('info');
      expect(attn.incidentId).toBe('test123');
    });

    it('preserves since when level unchanged', () => {
      const prev: Attention = {
        level: 'warn',
        since: '2026-01-01T00:00:00.000Z',
        reason: 'old reason',
        recommendedActions: [],
        incidentId: null,
      };
      const attn = computeAttention(warnRisk, null, null, prev);
      expect(attn.level).toBe('warn');
      expect(attn.since).toBe('2026-01-01T00:00:00.000Z');
    });

    it('resets since when level changes', () => {
      const prev: Attention = {
        level: 'none',
        since: '2026-01-01T00:00:00.000Z',
        reason: 'old reason',
        recommendedActions: [],
        incidentId: null,
      };
      const attn = computeAttention(warnRisk, null, null, prev);
      expect(attn.level).toBe('warn');
      expect(attn.since).not.toBe('2026-01-01T00:00:00.000Z');
    });
  });

  describe('isStateFresh', () => {
    it('returns true for recent state', () => {
      const state = emptyState();
      state.updatedAt = new Date().toISOString();
      expect(isStateFresh(state, 10)).toBe(true);
    });

    it('returns false for old state', () => {
      const state = emptyState();
      state.updatedAt = new Date(Date.now() - 60000).toISOString();
      expect(isStateFresh(state, 10)).toBe(false);
    });

    it('rejects future updatedAt timestamps', () => {
      const now = Date.now();
      const state = emptyState();
      state.updatedAt = new Date(now + 60_000).toISOString();
      expect(isStateFresh(state, 10, now)).toBe(false);
    });

    it('rejects invalid updatedAt timestamps', () => {
      const state = emptyState();
      state.updatedAt = 'not-a-timestamp';
      expect(isStateFresh(state, 10)).toBe(false);
    });

    it('rejects state whose daemon PID is dead', () => {
      const now = Date.now();
      const state = emptyState();
      state.updatedAt = new Date(now).toISOString();
      state.daemonRunning = true;
      state.daemonPid = 999999;
      expect(isStateFresh(state, 10, now, () => false)).toBe(false);
      expect(isStateFresh(state, 10, now, () => true)).toBe(true);
    });
  });

  describe('isProcessAlive', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('returns true for current process PID', () => {
      expect(isProcessAlive(process.pid)).toBe(true);
    });

    it('returns false for invalid or non-positive PIDs', () => {
      expect(isProcessAlive(0)).toBe(false);
      expect(isProcessAlive(-5)).toBe(false);
      expect(isProcessAlive(1.5)).toBe(false);
      expect(isProcessAlive(Number.NaN)).toBe(false);
    });

    it('returns false when process.kill throws ESRCH', () => {
      vi.spyOn(process, 'kill').mockImplementation(() => {
        const err = new Error('no such process') as NodeJS.ErrnoException;
        err.code = 'ESRCH';
        throw err;
      });
      expect(isProcessAlive(424242)).toBe(false);
    });

    it('returns true when process.kill throws EPERM (process exists, owned by another user)', () => {
      vi.spyOn(process, 'kill').mockImplementation(() => {
        const err = new Error('operation not permitted') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      });
      expect(isProcessAlive(1)).toBe(true);
    });
  });

  describe('atomicWriteFile and withFileLock', () => {
    let tempDir: string;

    beforeEach(async () => {
      tempDir = await mkdtemp(join(tmpdir(), 'guardian-state-hardening-'));
    });

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    it('atomicWriteFile writes content with unique temp files and leaves no temp artifacts', async () => {
      const target = join(tempDir, 'nested', 'state.json');
      await Promise.all([
        atomicWriteFile(target, '{"v":1}'),
        atomicWriteFile(target, '{"v":2}'),
        atomicWriteFile(target, '{"v":3}'),
      ]);

      const content = await readFile(target, 'utf-8');
      expect(['{"v":1}', '{"v":2}', '{"v":3}']).toContain(content);

      const files = await readdir(join(tempDir, 'nested'));
      expect(files).toEqual(['state.json']);
    });

    it('atomicWriteFile cleans up unique temp file when rename fails', async () => {
      const targetDir = join(tempDir, 'blocked-target');
      await mkdir(targetDir, { recursive: true });
      await writeFile(join(targetDir, 'child.txt'), 'keep', 'utf-8');

      await expect(atomicWriteFile(targetDir, 'data')).rejects.toThrow();

      const entries = await readdir(tempDir);
      expect(entries.filter(e => e.includes('.tmp.'))).toHaveLength(0);
    });

    it('withFileLock acquires and removes lockfile cleanly', async () => {
      const target = join(tempDir, 'data.json');
      const lockPath = `${target}.lock`;

      const value = await withFileLock(target, async () => {
        const raw = await readFile(lockPath, 'utf-8');
        const payload = JSON.parse(raw) as { pid: number; createdAt: number; token: string };
        expect(payload.pid).toBe(process.pid);
        expect(typeof payload.token).toBe('string');
        return 'ok';
      });

      expect(value).toBe('ok');
      const entries = await readdir(tempDir);
      expect(entries).not.toContain('data.json.lock');
    });

    it('withFileLock waits under contention and succeeds once lock is released', async () => {
      const target = join(tempDir, 'contended.json');
      const lockPath = `${target}.lock`;

      await writeFile(
        lockPath,
        JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: 'holder' }),
        'utf-8',
      );

      setTimeout(() => {
        rm(lockPath, { force: true }).catch(() => {});
      }, 35);

      const result = await withFileLock(
        target,
        async () => 'acquired-after-wait',
        { timeoutMs: 2000, retryMinMs: 5, retryMaxMs: 20 },
      );
      expect(result).toBe('acquired-after-wait');
    });

    it('withFileLock recovers stale lock left by a dead PID', async () => {
      const target = join(tempDir, 'stale-pid.json');
      const lockPath = `${target}.lock`;

      await writeFile(
        lockPath,
        JSON.stringify({ pid: 999999, createdAt: Date.now(), token: 'dead-owner' }),
        'utf-8',
      );

      const result = await withFileLock(
        target,
        async () => 'recovered-dead-pid',
        { timeoutMs: 1000, staleMs: 60_000, isPidAlive: () => false },
      );
      expect(result).toBe('recovered-dead-pid');
    });

    it('withFileLock recovers stale lock past staleMs threshold', async () => {
      const target = join(tempDir, 'stale-age.json');
      const lockPath = `${target}.lock`;

      await writeFile(
        lockPath,
        JSON.stringify({ pid: process.pid, createdAt: Date.now() - 10_000, token: 'old-owner' }),
        'utf-8',
      );

      const result = await withFileLock(
        target,
        async () => 'recovered-old-lock',
        { timeoutMs: 1000, staleMs: 500, isPidAlive: () => true },
      );
      expect(result).toBe('recovered-old-lock');
    });

    it('withFileLock recovers corrupt unparseable lockfile older than staleMs', async () => {
      const target = join(tempDir, 'stale-corrupt.json');
      const lockPath = `${target}.lock`;

      await writeFile(lockPath, 'not-valid-json', 'utf-8');
      const oldTime = new Date(Date.now() - 10_000);
      await utimes(lockPath, oldTime, oldTime);

      const result = await withFileLock(
        target,
        async () => 'recovered-corrupt-lock',
        { timeoutMs: 1000, staleMs: 500 },
      );
      expect(result).toBe('recovered-corrupt-lock');
    });

    it('withFileLock times out with ELOCKTIMEOUT when an active lock is never released', async () => {
      const target = join(tempDir, 'active-lock.json');
      const lockPath = `${target}.lock`;

      await writeFile(
        lockPath,
        JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: 'active' }),
        'utf-8',
      );

      await expect(
        withFileLock(
          target,
          async () => 'should-not-run',
          { timeoutMs: 60, staleMs: 60_000, retryMinMs: 10, retryMaxMs: 20, isPidAlive: () => true },
        ),
      ).rejects.toMatchObject({ code: 'ELOCKTIMEOUT' });
    });

    it('withFileLock does not unlink a lockfile replaced by another owner', async () => {
      const target = join(tempDir, 'token-guard.json');
      const lockPath = `${target}.lock`;

      await withFileLock(target, async () => {
        await writeFile(
          lockPath,
          JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: 'other-owner' }),
          'utf-8',
        );
      });

      const remaining = await readFile(lockPath, 'utf-8');
      expect(remaining).toContain('other-owner');
    });
  });

  describe('hardened readState / writeState / withStateLock', () => {
    let tempDir: string;
    let statePath: string;

    beforeEach(async () => {
      tempDir = await mkdtemp(join(tmpdir(), 'guardian-state-io-'));
      statePath = join(tempDir, 'state.json');
    });

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    it('returns null when state file does not exist (ENOENT)', async () => {
      expect(await readState({ statePath })).toBeNull();
    });

    it('surfaces non-ENOENT read errors as STATE_READ_FAILED instead of returning null', async () => {
      await mkdir(statePath, { recursive: true });
      await expect(readState({ statePath })).rejects.toMatchObject({
        name: 'GuardianError',
        code: 'STATE_READ_FAILED',
      });
    });

    it('rejects far-future updatedAt by clamping to epoch (stale)', async () => {
      const now = 1_750_000_000_000;
      const state = emptyState();
      state.updatedAt = new Date(now + MAX_STATE_FUTURE_SKEW_MS + 60_000).toISOString();
      state.daemonStartedAt = new Date(now + 60_000).toISOString();
      state.attention.since = new Date(now + 60_000).toISOString();

      await writeState(state, statePath);
      const read = await readState({ statePath, now });

      expect(read).not.toBeNull();
      expect(read!.updatedAt).toBe(new Date(0).toISOString());
      expect(read!.daemonStartedAt).toBe(new Date(now).toISOString());
      expect(read!.attention.since).toBe(new Date(now).toISOString());
      expect(isStateFresh(read!, 10, now)).toBe(false);
    });

    it('clamps minor forward clock skew on updatedAt to now', async () => {
      const now = 1_750_000_000_000;
      const state = emptyState();
      state.updatedAt = new Date(now + 1000).toISOString();

      await writeState(state, statePath);
      const read = await readState({ statePath, now });

      expect(read).not.toBeNull();
      expect(read!.updatedAt).toBe(new Date(now).toISOString());
      expect(isStateFresh(read!, 10, now)).toBe(true);
    });

    it('marks daemonRunning false and clears daemonPid when daemon PID is dead', async () => {
      const now = Date.now();
      const state = emptyState();
      state.updatedAt = new Date(now).toISOString();
      state.daemonRunning = true;
      state.daemonPid = 999999;

      await writeState(state, statePath);
      const read = await readState({ statePath, now, isPidAlive: () => false });

      expect(read).not.toBeNull();
      expect(read!.daemonRunning).toBe(false);
      expect(read!.daemonPid).toBeNull();
    });

    it('preserves daemonRunning when daemon PID is alive', async () => {
      const now = Date.now();
      const state = emptyState();
      state.updatedAt = new Date(now).toISOString();
      state.daemonRunning = true;
      state.daemonPid = process.pid;

      await writeState(state, statePath);
      const read = await readState({ statePath, now, isPidAlive: () => true });

      expect(read).not.toBeNull();
      expect(read!.daemonRunning).toBe(true);
      expect(read!.daemonPid).toBe(process.pid);
    });

    it('backs up corrupt JSON and returns null', async () => {
      await writeFile(statePath, '{corrupt json', 'utf-8');
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const read = await readState({ statePath });
        expect(read).toBeNull();
        const entries = await readdir(tempDir);
        expect(entries.some(e => e.startsWith('state.json.corrupt.'))).toBe(true);
      } finally {
        errSpy.mockRestore();
      }
    });

    it('withStateLock serializes read-modify-write cycles on state.json', async () => {
      const initial = emptyState();
      initial.pollCount = 0;
      await writeState(initial, statePath);

      await Promise.all([1, 2, 3].map(() =>
        withStateLock(
          async () => {
            const current = (await readState({ statePath })) ?? emptyState();
            current.pollCount += 1;
            await writeState(current, statePath);
          },
          undefined,
          statePath,
        ),
      ));

      const final = await readState({ statePath });
      expect(final!.pollCount).toBe(3);
    });
  });
});
