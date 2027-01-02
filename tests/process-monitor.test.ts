import { describe, it, expect, beforeEach, vi } from 'vitest';
import { promisify } from 'util';
import type * as childProcess from 'child_process';
import {
  findClaudeProcesses,
  parseWindowsProcessList,
  parsePosixPsOutput,
  parseEtimeSeconds,
  resetCpuSamples,
  checkActivitySignals,
  assessHangRisk,
  recommendActions,
  type ClaudeProcess,
  type ActivitySignals,
  type HangRisk,
} from '../src/process-monitor.js';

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

describe('process-monitor', () => {
  beforeEach(() => {
    resetCpuSamples();
  });

  describe('batched parsers (zero per-PID subprocesses)', () => {
    it('parses Windows single object and array JSON with CPU delta and handleCount', () => {
      const single = JSON.stringify({
        Id: 101,
        ProcessName: 'claude',
        CPU: 10,
        WorkingSet64: 100 * 1024 * 1024,
        HandleCount: 321,
        UptimeSeconds: 60,
      });
      const tick1 = parseWindowsProcessList(single, 1000);
      expect(tick1).toHaveLength(1);
      expect(tick1[0]).toEqual({
        pid: 101,
        name: 'claude',
        cpuPercent: 0,
        memoryMB: 100,
        uptimeSeconds: 60,
        handleCount: 321,
      });

      const batch = JSON.stringify([
        { Id: 101, ProcessName: 'claude', CPU: 11, WorkingSet64: 110 * 1024 * 1024, HandleCount: 330, UptimeSeconds: 62 },
        { Id: 202, ProcessName: 'claude-code', CPU: 5, WorkingSet64: 50 * 1024 * 1024, HandleCount: 150, UptimeSeconds: null },
      ]);
      const tick2 = parseWindowsProcessList(batch, 3000);
      expect(tick2).toHaveLength(2);
      expect(tick2[0].cpuPercent).toBe(50); // 1 CPU-sec over 2 wall-sec = 50%
      expect(tick2[0].handleCount).toBe(330);
      expect(tick2[1].uptimeSeconds).toBe(0);
      expect(tick2[1].handleCount).toBe(150);

      // Empty list clears stale samples cleanly.
      expect(parseWindowsProcessList('', 5000)).toEqual([]);
    });

    it('parses POSIX ps output and elapsed time formats, filtering exact claude executable', () => {
      expect(parseEtimeSeconds('05:30')).toBe(330);
      expect(parseEtimeSeconds('01:02:03')).toBe(3723);
      expect(parseEtimeSeconds('2-03:04:05')).toBe(2 * 86400 + 3 * 3600 + 4 * 60 + 5);

      const sample = [
        ' 1234  12.5 204800   01:02:03 claude',
        ' 5678   0.5 102400      05:30 /usr/local/bin/claude',
        ' 9999  99.0 512000 1-00:00:00 code',
        ' 8888   1.0  51200      00:10 claude-helper',
      ].join('\n');
      const procs = parsePosixPsOutput(sample);
      expect(procs).toEqual([
        { pid: 1234, name: 'claude', cpuPercent: 12.5, memoryMB: 200, uptimeSeconds: 3723 },
        { pid: 5678, name: '/usr/local/bin/claude', cpuPercent: 0.5, memoryMB: 100, uptimeSeconds: 330 },
      ]);
    });

    it('executes exactly 1 batched subprocess call for 10 processes', async () => {
      mockState.calls.length = 0;
      const tenWin = JSON.stringify(
        Array.from({ length: 10 }, (_, i) => ({
          Id: 1000 + i,
          ProcessName: 'claude',
          CPU: i * 1.5,
          WorkingSet64: 100 * 1024 * 1024,
          HandleCount: 200 + i,
          UptimeSeconds: 120 + i,
        })),
      );
      const tenPosix = Array.from({ length: 10 }, (_, i) =>
        ` ${1000 + i} 1.5 102400 02:00 claude`,
      ).join('\n');
      mockState.nextStdout = process.platform === 'win32' ? tenWin : tenPosix;

      const result = await findClaudeProcesses();
      expect(result.enumerationError).toBeNull();
      expect(result.processes).toHaveLength(10);
      expect(mockState.calls).toHaveLength(1);
      if (process.platform === 'win32') {
        expect(result.processes.every(p => typeof p.handleCount === 'number')).toBe(true);
      }
    });
  });
  describe('findClaudeProcesses', () => {
    it('returns an array (may be empty if no Claude running)', { timeout: 20_000 }, async () => {
      const result = await findClaudeProcesses();
      expect(result).toHaveProperty('processes');
      expect(result).toHaveProperty('enumerationError');
      expect(Array.isArray(result.processes)).toBe(true);
      for (const p of result.processes) {
        expect(p).toHaveProperty('pid');
        expect(p).toHaveProperty('name');
        expect(p).toHaveProperty('cpuPercent');
        expect(p).toHaveProperty('memoryMB');
        expect(p).toHaveProperty('uptimeSeconds');
        expect(typeof p.pid).toBe('number');
        expect(typeof p.cpuPercent).toBe('number');
      }
    });
  });

  describe('checkActivitySignals', () => {
    it('returns activity signals with log mtime and cpuActive', async () => {
      const processes: ClaudeProcess[] = [];
      const signals = await checkActivitySignals(processes);
      expect(signals).toHaveProperty('logLastModifiedSecondsAgo');
      expect(signals).toHaveProperty('cpuActive');
      expect(signals).toHaveProperty('sources');
      expect(Array.isArray(signals.sources)).toBe(true);
      expect(typeof signals.cpuActive).toBe('boolean');
    });

    it('reports cpuActive=true when a process has high CPU', async () => {
      const processes: ClaudeProcess[] = [
        { pid: 1, name: 'claude', cpuPercent: 50, memoryMB: 500, uptimeSeconds: 100 },
      ];
      const signals = await checkActivitySignals(processes);
      expect(signals.cpuActive).toBe(true);
      expect(signals.sources).toContain('cpu');
    });

    it('reports cpuActive=false when all processes have low CPU', async () => {
      const processes: ClaudeProcess[] = [
        { pid: 1, name: 'claude', cpuPercent: 1, memoryMB: 500, uptimeSeconds: 100 },
      ];
      const signals = await checkActivitySignals(processes);
      expect(signals.cpuActive).toBe(false);
      expect(signals.sources).not.toContain('cpu');
    });
  });

  describe('assessHangRisk', () => {
    // Helper: default healthy args
    const healthy = (overrides?: Partial<{
      procs: ClaudeProcess[];
      activity: ActivitySignals;
      diskFreeGB: number;
      hangThreshold: number;
      processAge: number;
      compositeQuiet: number;
    }>) => {
      const o = overrides ?? {};
      return assessHangRisk(
        o.procs ?? [{ pid: 1, name: 'claude', cpuPercent: 20, memoryMB: 500, uptimeSeconds: 3600 }],
        o.activity ?? { logLastModifiedSecondsAgo: 5, cpuActive: true, sources: ['log-mtime', 'cpu'] },
        o.diskFreeGB ?? 100,
        o.hangThreshold ?? 300,
        o.processAge ?? 120,     // past grace
        o.compositeQuiet ?? 0,
      );
    };

    it('returns ok when everything is healthy', () => {
      const risk = healthy();
      expect(risk.level).toBe('ok');
      expect(risk.cpuHot).toBe(false);
      expect(risk.memoryHigh).toBe(false);
      expect(risk.diskLow).toBe(false);
      expect(risk.graceRemainingSeconds).toBe(0);
      expect(risk.reasons).toHaveLength(0);
    });

    it('returns ok during grace window even if quiet', () => {
      const risk = healthy({
        activity: { logLastModifiedSecondsAgo: 600, cpuActive: false, sources: [] },
        processAge: 30,         // within 60s grace
        compositeQuiet: 30,
      });
      expect(risk.level).toBe('ok');
      expect(risk.graceRemainingSeconds).toBe(30);
    });

    it('returns warn only when BOTH log quiet AND CPU low exceed threshold', () => {
      // Log quiet but CPU active → ok
      const risk1 = healthy({
        activity: { logLastModifiedSecondsAgo: 600, cpuActive: true, sources: ['cpu'] },
        compositeQuiet: 0,
      });
      expect(risk1.level).toBe('ok');

      // CPU low but log recent → ok
      const risk2 = healthy({
        activity: { logLastModifiedSecondsAgo: 5, cpuActive: false, sources: ['log-mtime'] },
        compositeQuiet: 0,
      });
      expect(risk2.level).toBe('ok');

      // Both quiet, exceeds threshold → warn
      const risk3 = healthy({
        activity: { logLastModifiedSecondsAgo: 600, cpuActive: false, sources: [] },
        compositeQuiet: 400,
      });
      expect(risk3.level).toBe('warn');
      expect(risk3.noActivitySeconds).toBe(400);
    });

    it('escalates to critical after criticalAfterSeconds beyond warn threshold', () => {
      // compositeQuiet > hangThreshold + criticalAfterSeconds (300 + 600 = 900)
      const risk = healthy({
        activity: { logLastModifiedSecondsAgo: 1000, cpuActive: false, sources: [] },
        compositeQuiet: 950,
      });
      expect(risk.level).toBe('critical');
    });

    it('returns warn when disk is low (even during grace)', () => {
      const risk = healthy({
        diskFreeGB: 3,
        processAge: 10, // within grace
      });
      expect(risk.level).toBe('warn');
      expect(risk.diskLow).toBe(true);
    });

    it('returns warn when CPU hot + memory high', () => {
      const risk = healthy({
        procs: [{ pid: 1, name: 'claude', cpuPercent: 98, memoryMB: 5000, uptimeSeconds: 3600 }],
        activity: { logLastModifiedSecondsAgo: 5, cpuActive: true, sources: ['log-mtime', 'cpu'] },
      });
      expect(risk.level).toBe('warn');
      expect(risk.cpuHot).toBe(true);
      expect(risk.memoryHigh).toBe(true);
    });

    it('includes cpuLowSeconds when CPU is low', () => {
      const risk = healthy({
        activity: { logLastModifiedSecondsAgo: 600, cpuActive: false, sources: [] },
        compositeQuiet: 400,
      });
      expect(risk.cpuLowSeconds).toBe(400);
    });
  });

  describe('recommendActions', () => {
    it('returns empty for ok risk', () => {
      const risk: HangRisk = {
        level: 'ok', noActivitySeconds: 0, cpuLowSeconds: 0,
        cpuHot: false, memoryHigh: false, diskLow: false,
        graceRemainingSeconds: 0, reasons: [],
      };
      expect(recommendActions(risk)).toHaveLength(0);
    });

    it('recommends preflight_fix for low disk', () => {
      const risk: HangRisk = {
        level: 'warn', noActivitySeconds: 0, cpuLowSeconds: 0,
        cpuHot: false, memoryHigh: false, diskLow: true,
        graceRemainingSeconds: 0, reasons: ['Disk low'],
      };
      const actions = recommendActions(risk);
      expect(actions).toContain('preflight_fix');
    });

    it('recommends doctor + restart for critical', () => {
      const risk: HangRisk = {
        level: 'critical', noActivitySeconds: 950, cpuLowSeconds: 950,
        cpuHot: false, memoryHigh: false, diskLow: false,
        graceRemainingSeconds: 0, reasons: ['No activity for 950s'],
      };
      const actions = recommendActions(risk);
      expect(actions).toContain('doctor');
      expect(actions).toContain('restart_prompt');
    });

    it('recommends reduce_concurrency for CPU/memory warn', () => {
      const risk: HangRisk = {
        level: 'warn', noActivitySeconds: 0, cpuLowSeconds: 0,
        cpuHot: true, memoryHigh: true, diskLow: false,
        graceRemainingSeconds: 0, reasons: ['CPU hot', 'Memory high'],
      };
      const actions = recommendActions(risk);
      expect(actions).toContain('reduce_concurrency');
    });
  });
});
