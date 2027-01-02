import { execFile } from 'child_process';
import { basename } from 'path';
import { promisify } from 'util';
import { getClaudeProjectsPath, THRESHOLDS } from './defaults.js';
import { listFilesWithStats, pathExists } from './fs-utils.js';

const execFileAsync = promisify(execFile);

interface CpuSample {
  cpuSeconds: number;
  timestampMs: number;
}

const prevCpuSamples = new Map<number, CpuSample>();

/** Clear cached CPU delta samples (for tests). */
export function resetCpuSamples(): void {
  prevCpuSamples.clear();
}

/** Parse POSIX `ps` elapsed time (`[[dd-]hh:]mm:ss`) into seconds. */
export function parseEtimeSeconds(raw: string): number {
  const s = raw.trim();
  if (!s) return 0;
  let days = 0;
  let rest = s;
  const dashIdx = s.indexOf('-');
  if (dashIdx !== -1) {
    days = Number.parseInt(s.slice(0, dashIdx), 10) || 0;
    rest = s.slice(dashIdx + 1);
  }
  const parts = rest.split(':').map(p => Number.parseInt(p, 10));
  if (parts.some(n => Number.isNaN(n))) return 0;
  if (parts.length === 3) {
    return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  if (parts.length === 2) {
    return days * 86400 + parts[0] * 60 + parts[1];
  }
  if (parts.length === 1) {
    return days * 86400 + parts[0];
  }
  return 0;
}

/**
 * Parse batched Windows PowerShell JSON output into ClaudeProcess entries.
 * Computes CPU% from cumulative CPU-second deltas without spawning per-PID
 * `pidusage` subprocesses, and captures HandleCount in the same query.
 */
export function parseWindowsProcessList(
  stdout: string,
  nowMs: number = Date.now(),
): ClaudeProcess[] {
  const trimmed = stdout.trim();
  if (!trimmed) {
    prevCpuSamples.clear();
    return [];
  }
  const raw = JSON.parse(trimmed);
  const items = Array.isArray(raw) ? raw : [raw];
  const alivePids = new Set<number>();
  const processes: ClaudeProcess[] = [];

  for (const item of items) {
    const pid = Number(item?.Id);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    alivePids.add(pid);

    let cpuPercent = 0;
    const cpuSeconds = typeof item.CPU === 'number' && Number.isFinite(item.CPU) ? item.CPU : null;
    if (cpuSeconds !== null) {
      const prev = prevCpuSamples.get(pid);
      if (prev && nowMs > prev.timestampMs && cpuSeconds >= prev.cpuSeconds) {
        const dtSec = (nowMs - prev.timestampMs) / 1000;
        cpuPercent = Math.round(((cpuSeconds - prev.cpuSeconds) / dtSec) * 100 * 100) / 100;
      }
      prevCpuSamples.set(pid, { cpuSeconds, timestampMs: nowMs });
    }

    const workingSet = typeof item.WorkingSet64 === 'number' && Number.isFinite(item.WorkingSet64)
      ? item.WorkingSet64
      : 0;
    const uptime = typeof item.UptimeSeconds === 'number' && Number.isFinite(item.UptimeSeconds)
      ? Math.max(0, Math.round(item.UptimeSeconds))
      : 0;
    const handleCount = typeof item.HandleCount === 'number' && Number.isFinite(item.HandleCount)
      ? Math.max(0, Math.trunc(item.HandleCount))
      : null;

    processes.push({
      pid,
      name: typeof item.ProcessName === 'string' && item.ProcessName ? item.ProcessName : 'claude',
      cpuPercent,
      memoryMB: Math.round((workingSet / (1024 * 1024)) * 100) / 100,
      uptimeSeconds: uptime,
      handleCount,
    });
  }

  for (const pid of prevCpuSamples.keys()) {
    if (!alivePids.has(pid)) prevCpuSamples.delete(pid);
  }

  return processes;
}

/**
 * Parse batched POSIX `ps -ax -o pid=,pcpu=,rss=,etime=,comm=` output,
 * keeping only executables whose basename is `claude` (matching `pgrep -x claude`).
 */
export function parsePosixPsOutput(stdout: string): ClaudeProcess[] {
  const processes: ClaudeProcess[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /^(\d+)\s+([0-9.]+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const pid = Number.parseInt(m[1], 10);
    const cpuPercent = Number.parseFloat(m[2]);
    const rssKB = Number.parseInt(m[3], 10);
    const etime = m[4];
    const comm = m[5].trim();
    if (basename(comm) !== 'claude') continue;
    processes.push({
      pid,
      name: comm || 'claude',
      cpuPercent: Number.isFinite(cpuPercent) ? Math.round(cpuPercent * 100) / 100 : 0,
      memoryMB: Number.isFinite(rssKB) ? Math.round((rssKB / 1024) * 100) / 100 : 0,
      uptimeSeconds: parseEtimeSeconds(etime),
    });
  }
  return processes;
}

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

/** Find PIDs that look like Claude Code processes in a single batched OS query. */
export async function findClaudeProcesses(): Promise<FindProcessesResult> {
  let processes: ClaudeProcess[] = [];
  let enumerationError: string | null = null;

  try {
    if (process.platform === 'win32') {
      const script = [
        "$now = Get-Date",
        "Get-Process | Where-Object { $_.ProcessName -match '^claude' } | ForEach-Object {",
        "  $up = $null",
        "  try { if ($_.StartTime) { $up = [int][Math]::Max(0, ($now - $_.StartTime).TotalSeconds) } } catch {}",
        "  [PSCustomObject]@{ Id = $_.Id; ProcessName = $_.ProcessName; CPU = $_.CPU; WorkingSet64 = $_.WorkingSet64; HandleCount = $_.HandleCount; UptimeSeconds = $up }",
        "} | ConvertTo-Json -Compress",
      ].join('; ');
      const { stdout } = await execFileAsync(
        'powershell',
        ['-NoProfile', '-Command', script],
        { timeout: 15_000 },
      );
      processes = parseWindowsProcessList(stdout);
    } else {
      // Single batched ps invocation (Linux procps + macOS BSD compatible).
      const { stdout } = await execFileAsync(
        'ps',
        ['-ax', '-o', 'pid=,pcpu=,rss=,etime=,comm='],
        { timeout: 5000 },
      );
      processes = parsePosixPsOutput(stdout);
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
