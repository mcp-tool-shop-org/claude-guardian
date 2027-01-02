import { readFile, copyFile } from 'fs/promises';
import { getBudgetPath, BUDGET_THRESHOLDS } from './defaults.js';
import { atomicWriteFile, withFileLock, writeJournalEntry, type FileLockOptions } from './fs-utils.js';
import { wrapError } from './errors.js';
import type { RiskLevel } from './process-monitor.js';

/**
 * In-process FIFO queue + cross-process lockfile to serialize budget
 * read-modify-write cycles across daemon, CLI, and MCP processes.
 */
let budgetLockQueue: Promise<void> = Promise.resolve();

export async function withBudgetLock<T>(
  fn: () => Promise<T>,
  lockOptions?: FileLockOptions,
  budgetPath: string = getBudgetPath(),
): Promise<T> {
  let release: () => void;
  const next = new Promise<void>(resolve => { release = resolve; });
  const prev = budgetLockQueue;
  budgetLockQueue = next;
  await prev;
  try {
    return await withFileLock(budgetPath, fn, lockOptions);
  } finally {
    release!();
  }
}

/** A single concurrency lease. */
export interface BudgetLease {
  id: string;
  slots: number;
  reason: string;
  grantedAt: string;
  expiresAt: string;
}

/** Persisted budget state. */
export interface BudgetData {
  /** Current effective cap (may be reduced from baseCap). */
  currentCap: number;
  /** Base cap (maxTokens). */
  baseCap: number;
  /** Active leases. */
  leases: BudgetLease[];
  /** Risk level that caused current cap reduction (null if at base). */
  capSetByRisk: RiskLevel | null;
  /** When cap was last changed. */
  capChangedAt: string;
  /** When risk last returned to ok (null if not ok). For hysteresis. */
  okSinceAt: string | null;
}

/** Write budget atomically using a unique temporary file and rename. */
export async function writeBudget(
  data: BudgetData,
  budgetPath: string = getBudgetPath(),
): Promise<void> {
  const json = JSON.stringify(data, null, 2);

  try {
    await atomicWriteFile(budgetPath, json);
  } catch (err) {
    throw wrapError(err, 'BUDGET_WRITE_FAILED', 'Check disk space and permissions on ~/.claude-guardian/');
  }
}

/**
 * Read the current budget. Returns null if no budget file exists.
 * Surfaces permission/I/O errors (e.g. EACCES/EPERM) instead of treating them as missing state.
 * If the file exists but is corrupt, backs it up and returns null with a warning.
 */
export async function readBudget(budgetPath: string = getBudgetPath()): Promise<BudgetData | null> {
  let content: string;
  try {
    content = await readFile(budgetPath, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return null; // File doesn't exist — normal
    }
    throw wrapError(
      err,
      'BUDGET_READ_FAILED',
      'Check permissions on ~/.claude-guardian/budget.json',
    );
  }

  try {
    return JSON.parse(content) as BudgetData;
  } catch {
    // Corrupt budget file — back it up and reset
    const backupPath = budgetPath + '.corrupt.' + Date.now();
    try {
      await copyFile(budgetPath, backupPath);
    } catch {
      // Best-effort backup
    }
    console.error(`[guardian] WARNING: budget.json is corrupt. Backed up to ${backupPath} and resetting.`);
    writeJournalEntry({
      timestamp: new Date().toISOString(),
      action: 'corruption-recovery',
      detail: `budget.json was corrupt. Backed up to ${backupPath} and reset.`,
    }).catch(() => {});
    return null;
  }
}

/** Create an empty/default budget. */
export function emptyBudget(): BudgetData {
  return {
    currentCap: BUDGET_THRESHOLDS.baseCap,
    baseCap: BUDGET_THRESHOLDS.baseCap,
    leases: [],
    capSetByRisk: null,
    capChangedAt: new Date().toISOString(),
    okSinceAt: null,
  };
}
