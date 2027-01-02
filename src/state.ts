import { readFile, copyFile } from 'fs/promises';
import { join } from 'path';
import { getGuardianDataPath } from './defaults.js';
import {
  atomicWriteFile,
  isProcessAlive,
  withFileLock,
  writeJournalEntry,
  type FileLockOptions,
} from './fs-utils.js';
import { wrapError } from './errors.js';
import type { ClaudeProcess, ActivitySignals, HangRisk } from './process-monitor.js';
import type { Incident } from './incident.js';
import type { BudgetSummary } from './budget.js';

/** Maximum tolerated forward clock skew (ms) before a future `updatedAt` is rejected as stale. */
export const MAX_STATE_FUTURE_SKEW_MS = 5_000;

/** Optional overrides for `readState` (primarily for deterministic testing). */
export interface ReadStateOptions {
  /** Override current wall-clock time in ms. */
  now?: number;
  /** Override PID liveness probe (defaults to `isProcessAlive`). */
  isPidAlive?: (pid: number) => boolean;
  /** Override path to state.json. */
  statePath?: string;
}

export type AttentionLevel = 'none' | 'info' | 'warn' | 'critical';

/** Top-level "pay attention" signal for the agent. */
export interface Attention {
  /** Urgency level. */
  level: AttentionLevel;
  /** When this attention level started. */
  since: string;
  /** Human-readable reason. */
  reason: string;
  /** Concrete MCP-tool-based actions the agent should take. */
  recommendedActions: string[];
  /** Active incident ID (null if none). */
  incidentId: string | null;
}

/** Persisted state shared between daemon and MCP server. */
export interface GuardianState {
  /** When this state was last written. */
  updatedAt: string;
  /** Whether the watch daemon is running. */
  daemonRunning: boolean;
  /** Daemon PID (if running). */
  daemonPid: number | null;
  /** Detected Claude Code processes. */
  claudeProcesses: ClaudeProcess[];
  /** Activity signals from log directory + CPU. */
  activity: ActivitySignals;
  /** Current hang risk assessment (composite). */
  hangRisk: HangRisk;
  /** Recommended actions based on current state. */
  recommendedActions: string[];
  /** Disk free in GB. */
  diskFreeGB: number;
  /** Claude log size in MB. */
  claudeLogSizeMB: number;
  /** Active incident (or null if healthy). */
  activeIncident: Incident | null;
  /** Seconds since processes were first discovered (for grace). */
  processAgeSeconds: number;
  /** How long the composite quiet condition has held. */
  compositeQuietSeconds: number;
  /** Budget summary (null if budget not initialized). */
  budgetSummary: BudgetSummary | null;
  /** Top-level attention signal for the agent. */
  attention: Attention;
  /** When the daemon was started (ISO string, null if no daemon). */
  daemonStartedAt: string | null;
  /** Number of polls completed since daemon started. */
  pollCount: number;
}

function getStatePath(): string {
  return join(getGuardianDataPath(), 'state.json');
}

/**
 * In-process FIFO queue + cross-process lockfile to serialize state
 * read-modify-write cycles across daemon and MCP processes.
 */
let stateLockQueue: Promise<void> = Promise.resolve();

export async function withStateLock<T>(
  fn: () => Promise<T>,
  lockOptions?: FileLockOptions,
  statePath: string = getStatePath(),
): Promise<T> {
  let release: () => void;
  const next = new Promise<void>(resolve => { release = resolve; });
  const prev = stateLockQueue;
  stateLockQueue = next;
  await prev;
  try {
    return await withFileLock(statePath, fn, lockOptions);
  } finally {
    release!();
  }
}

/** Write state atomically using a unique temporary file and rename. */
export async function writeState(
  state: GuardianState,
  statePath: string = getStatePath(),
): Promise<void> {
  const json = JSON.stringify(state, null, 2);

  try {
    await atomicWriteFile(statePath, json);
  } catch (err) {
    throw wrapError(err, 'STATE_WRITE_FAILED', 'Check disk space and permissions on ~/.claude-guardian/');
  }
}

/** Clamp a future or invalid timestamp string to `now` (ISO). */
function clampTimestampToNow(iso: string, now: number): string {
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms > now) {
    return new Date(now).toISOString();
  }
  return iso;
}

/**
 * Harden a parsed state object on read:
 *  - Rejects far-future/invalid `updatedAt` (clamps to epoch so it is treated as stale)
 *    and clamps minor forward clock skew to `now`.
 *  - Clamps future `daemonStartedAt` and `attention.since` to `now`.
 *  - Detects dead daemon PIDs (`process.kill(pid, 0)`) and marks `daemonRunning = false`.
 */
function hardenState(state: GuardianState, options?: ReadStateOptions): GuardianState {
  const now = options?.now ?? Date.now();
  const checkAlive = options?.isPidAlive ?? isProcessAlive;

  const updatedMs = new Date(state.updatedAt).getTime();
  if (!Number.isFinite(updatedMs) || updatedMs > now + MAX_STATE_FUTURE_SKEW_MS) {
    state.updatedAt = new Date(0).toISOString();
  } else if (updatedMs > now) {
    state.updatedAt = new Date(now).toISOString();
  }

  if (state.daemonStartedAt !== null && typeof state.daemonStartedAt === 'string') {
    state.daemonStartedAt = clampTimestampToNow(state.daemonStartedAt, now);
  }

  if (state.attention && typeof state.attention.since === 'string') {
    state.attention.since = clampTimestampToNow(state.attention.since, now);
  }

  if (state.daemonRunning) {
    if (typeof state.daemonPid !== 'number' || !checkAlive(state.daemonPid)) {
      state.daemonRunning = false;
      state.daemonPid = null;
    }
  }

  return state;
}

/**
 * Read the current state. Returns null if no state file exists.
 * Surfaces permission/I/O errors (e.g. EACCES/EPERM) instead of treating them as missing state.
 * Hardens timestamps and daemon PID liveness on read.
 * If the file exists but is corrupt, backs it up and returns null with a warning.
 */
export async function readState(options?: ReadStateOptions): Promise<GuardianState | null> {
  const statePath = options?.statePath ?? getStatePath();
  let content: string;
  try {
    content = await readFile(statePath, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return null; // File doesn't exist — normal
    }
    throw wrapError(
      err,
      'STATE_READ_FAILED',
      'Check permissions on ~/.claude-guardian/state.json',
    );
  }

  try {
    const parsed = JSON.parse(content) as GuardianState;
    return hardenState(parsed, options);
  } catch {
    // Corrupt state file — back it up and reset
    const backupPath = statePath + '.corrupt.' + Date.now();
    try {
      await copyFile(statePath, backupPath);
    } catch {
      // Best-effort backup
    }
    console.error(`[guardian] WARNING: state.json is corrupt. Backed up to ${backupPath} and resetting.`);
    // Best-effort journal entry for corruption recovery
    writeJournalEntry({
      timestamp: new Date().toISOString(),
      action: 'corruption-recovery',
      detail: `state.json was corrupt. Backed up to ${backupPath} and reset.`,
    }).catch(() => {});
    return null;
  }
}

/**
 * Check if the persisted state is fresh (written within last N seconds).
 * Rejects invalid or future `updatedAt` timestamps and dead daemon PIDs.
 */
export function isStateFresh(
  state: GuardianState,
  maxAgeSeconds: number = 10,
  now: number = Date.now(),
  isPidAlive: (pid: number) => boolean = isProcessAlive,
): boolean {
  const updatedMs = new Date(state.updatedAt).getTime();
  if (!Number.isFinite(updatedMs)) {
    return false;
  }
  const ageMs = now - updatedMs;
  if (ageMs < 0 || ageMs / 1000 >= maxAgeSeconds) {
    return false;
  }
  if (state.daemonRunning && (typeof state.daemonPid !== 'number' || !isPidAlive(state.daemonPid))) {
    return false;
  }
  return true;
}

/** Create an empty/default state. */
export function emptyState(): GuardianState {
  return {
    updatedAt: new Date().toISOString(),
    daemonRunning: false,
    daemonPid: null,
    claudeProcesses: [],
    activity: { logLastModifiedSecondsAgo: -1, cpuActive: false, sources: [], lastEnumerationError: null },
    hangRisk: {
      level: 'ok', noActivitySeconds: 0, cpuLowSeconds: 0,
      cpuHot: false, memoryHigh: false, diskLow: false,
      graceRemainingSeconds: 0, reasons: [],
    },
    recommendedActions: [],
    diskFreeGB: -1,
    claudeLogSizeMB: 0,
    activeIncident: null,
    processAgeSeconds: 0,
    compositeQuietSeconds: 0,
    budgetSummary: null,
    attention: { level: 'none', since: new Date().toISOString(), reason: 'All systems healthy', recommendedActions: [], incidentId: null },
    daemonStartedAt: null,
    pollCount: 0,
  };
}

/**
 * Compute the attention signal from current state.
 * Pass `previousAttention` to preserve `since` when level is unchanged.
 */
export function computeAttention(
  hangRisk: HangRisk,
  budgetSummary: BudgetSummary | null,
  activeIncident: Incident | null,
  previousAttention?: Attention,
): Attention {
  const actions: string[] = [];
  const reasons: string[] = [];
  let level: AttentionLevel = 'none';

  // Hang risk drives the main level
  if (hangRisk.level === 'critical') {
    level = 'critical';
    reasons.push('Hang risk is critical');
    actions.push('Run guardian_nudge to capture diagnostics');
    actions.push('Reduce concurrency — call guardian_budget_get to check cap');
    actions.push('If no recovery in 2 minutes, restart Claude Code');
  } else if (hangRisk.level === 'warn') {
    level = 'warn';
    reasons.push('Hang risk is elevated');
    actions.push('Run guardian_nudge for safe remediation');
    actions.push('Reduce concurrency — call guardian_budget_get to check cap');
    actions.push('Monitor with guardian_status');
  }

  // Disk low escalates to at least warn
  if (hangRisk.diskLow) {
    if (level === 'none') level = 'warn';
    reasons.push('Disk space is low');
    actions.push('Run guardian_preflight_fix to free space');
  }

  // Budget reduction is info level
  if (budgetSummary && budgetSummary.currentCap < budgetSummary.baseCap) {
    if (level === 'none') level = 'info';
    reasons.push(`Budget cap reduced to ${budgetSummary.currentCap}/${budgetSummary.baseCap}`);
    if (!actions.some(a => a.includes('guardian_budget_get'))) {
      actions.push('Call guardian_budget_acquire before heavy work');
    }
  }

  // Active incident at info minimum
  const incidentId = activeIncident?.id ?? null;
  if (activeIncident && level === 'none') {
    level = 'info';
    reasons.push(`Active incident: ${activeIncident.id}`);
  }

  // Preserve `since` if level unchanged
  const since = previousAttention && previousAttention.level === level
    ? previousAttention.since
    : new Date().toISOString();

  return {
    level,
    since,
    reason: reasons.join('; ') || 'All systems healthy',
    recommendedActions: actions,
    incidentId,
  };
}
