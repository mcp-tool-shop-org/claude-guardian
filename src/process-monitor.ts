import { execFile } from 'child_process';
import { promisify } from 'util';
import pidusage from 'pidusage';
import { getClaudeProjectsPath, THRESHOLDS } from './defaults.js';
import { listFilesWithStats, pathExists } from './fs-utils.js';

const execFileAsync = promisify(execFile);

export interface ClaudeProcess {
  pid: number;
  name: string;
  cpuPercent: number;
  memoryMB: number;
  uptimeSeconds: number;
  commandLine?: string;
  /** Open handles/FDs (null if unavailable, undefined if not fetched). */
  handleCount?: number | null;
}

export interface ActivitySignals {
  /** Seconds since any Claude log file was modified. */
  logLastModifiedSecondsAgo: number;
  /** Whether CPU is above the "low" threshold for any Claude process. */
  cpuActive: boolean;
  /** Which signal sources detected activity. */
  sources: string[];
  /** Last process enumeration error (null/undefined if none). */
  lastEnumerationError?: string | null;
}

export type RiskLevel = 'ok' | 'warn' | 'critical';

export interface HangRisk {
  level: RiskLevel;
  /** Seconds since composite "no activity" started (0 if active). */
  noActivitySeconds: number;
  /** Seconds of CPU being low across all processes (0 if CPU active). */
  cpuLowSeconds: number;
  cpuHot: boolean;
  memoryHigh: boolean;
  diskLow: boolean;
  /** Seconds remaining in grace window (0 if grace expired). */
  graceRemainingSeconds: number;
  reasons: string[];
}

export interface FindProcessesResult {
  processes: ClaudeProcess[];
  /** Non-null if the top-level enumeration command failed. */
  enumerationError: string | null;
}

/** Find PIDs that look like Claude Code processes. */
export async function findClaudeProcesses(): Promise<FindProcessesResult> {
  const processes: ClaudeProcess[] = [];
  let enumerationError: string | null = null;

  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync('powershell', [
        '-NoProfile', '-Command',
        `Get-Process | Where-Object { $_.ProcessName -match '^claude' } | Select-Object Id, ProcessName, CPU, WorkingSet64 | ConvertTo-Json -Compress`,
      ], { timeout: 5000 });

      if (stdout.trim()) {
        const raw = JSON.parse(stdout.trim());
        const items = Array.isArray(raw) ? raw : [raw];
        for (const item of items) {
          if (!item.Id) continue;
          try {
            const usage = await pidusage(item.Id);
            processes.push({
              pid: item.Id,
              name: item.ProcessName || 'claude',
              cpuPercent: Math.round(usage.cpu * 100) / 100,
              memoryMB: Math.round((usage.memory / (1024 * 1024)) * 100) / 100,
              uptimeSeconds: Math.round(usage.elapsed / 1000),
            });
          } catch {
            processes.push({
              pid: item.Id,
              name: item.ProcessName || 'claude',
              cpuPercent: 0,
              memoryMB: Math.round((item.WorkingSet64 || 0) / (1024 * 1024)),
              uptimeSeconds: 0,
            });
          }
        }
      }
    } else {
      try {
        // Match executables starting with "claude" — excludes editors/scripts with "claude" in args
        const { stdout } = await execFileAsync('pgrep', ['-x', 'claude'], { timeout: 5000 });
        const pids = stdout.trim().split('\n').filter(Boolean).map(Number);

        for (const pid of pids) {
          try {
            const usage = await pidusage(pid);
            let name = 'claude';
            try {
              const { stdout: psOut } = await execFileAsync('ps', ['-p', String(pid), '-o', 'comm=']);
              name = psOut.trim() || 'claude';
            } catch { /* fallback */ }

            processes.push({
              pid,
              name,
              cpuPercent: Math.round(usage.cpu * 100) / 100,
              memoryMB: Math.round((usage.memory / (1024 * 1024)) * 100) / 100,
              uptimeSeconds: Math.round(usage.elapsed / 1000),
            });
          } catch { /* process disappeared */ }
        }
      } catch { /* pgrep found nothing */ }
    }
  } catch (err) {
    enumerationError = err instanceof Error ? err.message : String(err);
  }

  return { processes, enumerationError };
}

/** Check activity signals from Claude's log directory + process CPU. */
export async function checkActivitySignals(
  processes: ClaudeProcess[],
  enumerationError?: string | null,
  logSnapshot?: { mostRecentMtimeMs: number },
): Promise<ActivitySignals> {
  const sources: string[] = [];
  let mostRecentMtime = 0;

  if (logSnapshot) {
    mostRecentMtime = logSnapshot.mostRecentMtimeMs;
  } else {
    const claudePath = getClaudeProjectsPath();
    if (await pathExists(claudePath)) {
      // Single traversal with pre-fetched stats — no redundant stat calls
      const files = await listFilesWithStats(claudePath);
      for (const f of files) {
        if (f.mtimeMs > mostRecentMtime) {
          mostRecentMtime = f.mtimeMs;
        }
      }
    }
  }

  const logAge = mostRecentMtime > 0
    ? Math.round((Date.now() - mostRecentMtime) / 1000)
    : -1;

  if (logAge >= 0 && logAge < 300) {
    sources.push('log-mtime');
  }

  // CPU activity: any Claude process above low threshold = active
  const cpuActive = processes.some(p => p.cpuPercent > THRESHOLDS.cpuLowThreshold);
  if (cpuActive) {
    sources.push('cpu');
  }

  return {
    logLastModifiedSecondsAgo: logAge,
    cpuActive,
    sources,
    lastEnumerationError: enumerationError ?? null,
  };
}

/**
 * Composite hang risk assessment.
 *
 * Three-signal logic:
 *   - Signal A: log mtime quiet for hangThresholdSeconds
 *   - Signal B: CPU low (below cpuLowThreshold) — not doing work
 *   - Grace: first graceWindowSeconds after process discovery → always ok
 *
 * Escalation:
 *   - During grace → ok (no matter what)
 *   - A quiet AND B low for hangThresholdSeconds → warn
 *   - Stays warn for criticalAfterSeconds → critical
 */
export function assessHangRisk(
  processes: ClaudeProcess[],
  activity: ActivitySignals,
  diskFreeGB: number,
  hangThresholdSeconds: number,
  /** Seconds since processes were first discovered (for grace window). */
  processAgeSeconds: number,
  /** How long the composite "quiet+low-cpu" condition has been true. */
  compositeQuietSeconds: number,
): HangRisk {
  const reasons: string[] = [];
  const safeHangThreshold = Number.isFinite(hangThresholdSeconds) ? Math.max(0, hangThresholdSeconds) : 0;
  const safeProcessAge = Number.isFinite(processAgeSeconds) ? Math.max(0, processAgeSeconds) : 0;
  const safeQuiet = Number.isFinite(compositeQuietSeconds) ? Math.max(0, compositeQuietSeconds) : 0;

  // Grace window
  const graceRemaining = Math.max(0, THRESHOLDS.graceWindowSeconds - safeProcessAge);
  const inGrace = graceRemaining > 0;

  // Signal A: log quiet
  const logQuiet = activity.logLastModifiedSecondsAgo < 0 ||
    activity.logLastModifiedSecondsAgo > safeHangThreshold;

  // Signal B: CPU low across all processes
  const cpuLow = !activity.cpuActive;

  // Composite: both signals quiet
  const compositeQuiet = logQuiet && cpuLow;

  // CPU hot check (separate from hang — this is "pegged, maybe serialization storm")
  const cpuHot = processes.some(p => p.cpuPercent > 95);
  if (cpuHot) {
    const hotProcs = processes.filter(p => p.cpuPercent > 95);
    reasons.push(`CPU hot: ${hotProcs.map(p => `PID ${p.pid} at ${p.cpuPercent}%`).join(', ')}`);
  }

  // Memory high check
  const memoryHigh = processes.some(p => p.memoryMB > 4096);
  if (memoryHigh) {
    const bigProcs = processes.filter(p => p.memoryMB > 4096);
    reasons.push(`High memory: ${bigProcs.map(p => `PID ${p.pid} at ${p.memoryMB}MB`).join(', ')}`);
  }

  // Disk check
  const diskLow = Number.isFinite(diskFreeGB) && diskFreeGB >= 0 && diskFreeGB < 5;
  if (diskLow) {
    reasons.push(`Disk free: ${diskFreeGB}GB (< 5GB threshold)`);
  }

  // Risk level
  let level: RiskLevel = 'ok';

  if (inGrace) {
    // Grace window: only disk can cause warn, never hang-based escalation
    if (diskLow) {
      level = 'warn';
    }
  } else if (compositeQuiet && safeQuiet > safeHangThreshold) {
    // Both signals quiet beyond threshold
    if (safeQuiet > safeHangThreshold + THRESHOLDS.criticalAfterSeconds) {
      level = 'critical';
      reasons.push(`No activity for ${safeQuiet}s (logs quiet + CPU low) — critical threshold exceeded`);
    } else {
      level = 'warn';
      reasons.push(`No activity for ${safeQuiet}s (logs quiet + CPU low)`);
    }
  } else if (diskLow) {
    level = 'warn';
  } else if (cpuHot && memoryHigh) {
    level = 'warn';
  }

  return {
    level,
    noActivitySeconds: compositeQuiet ? safeQuiet : 0,
    cpuLowSeconds: cpuLow ? safeQuiet : 0,
    cpuHot,
    memoryHigh,
    diskLow,
    graceRemainingSeconds: graceRemaining,
    reasons,
  };
}

/** Suggest concrete actions based on risk assessment. */
export function recommendActions(risk: HangRisk): string[] {
  const actions: string[] = [];

  if (risk.diskLow) {
    actions.push('preflight_fix');
  }

  if (risk.level === 'critical') {
    actions.push('doctor');
    actions.push('restart_prompt');
  } else if (risk.level === 'warn') {
    if (risk.noActivitySeconds > 0) {
      actions.push('doctor');
    }
    if (risk.cpuHot || risk.memoryHigh) {
      actions.push('reduce_concurrency');
    }
  }

  return actions;
}
