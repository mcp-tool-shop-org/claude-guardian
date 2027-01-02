import { getDiskFreeGB, bytesToMB, writeJournalEntry } from './fs-utils.js';
import { getClaudeProjectsPath, DEFAULT_CONFIG, THRESHOLDS } from './defaults.js';
import { findClaudeProcesses, checkActivitySignals, assessHangRisk, recommendActions, type RiskLevel } from './process-monitor.js';
import { readState, writeState, withStateLock, computeAttention, type GuardianState, type Attention } from './state.js';
import { IncidentTracker } from './incident.js';
import { Budget, budgetDataEqual } from './budget.js';
import { readBudget, writeBudget, emptyBudget, withBudgetLock, type BudgetLease } from './budget-store.js';
import { getHandleCounts } from './handle-count.js';
import { LogActivityTracker, fixLogs } from './log-manager.js';
import { generateBundle } from './doctor.js';
import { homedir } from 'os';

export interface WatchDaemonOptions {
  hangTimeoutSeconds: number;
  autoFix: boolean;
  verbose: boolean;
}

const DEFAULT_OPTIONS: WatchDaemonOptions = {
  hangTimeoutSeconds: DEFAULT_CONFIG.hangNoActivitySeconds,
  autoFix: false,
  verbose: false,
};

export interface BudgetPollSyncResult {
  budget: Budget;
  /** True only when budget.json was actually written to disk. */
  written: boolean;
  expired: BudgetLease[];
  capChanged: boolean;
}

/**
 * Reconcile budget leases and risk cap for a watch-daemon poll.
 *
 * Fast path: reads budget.json without acquiring the cross-process lock.
 * If the file exists and neither lease expiry nor cap/hysteresis adjustment
 * mutates any persisted field, returns immediately with zero lock contention
 * and zero disk I/O. Only acquires `withBudgetLock` and writes when state
 * actually changes (or when initializing a missing budget.json).
 */
export async function syncBudgetForPoll(
  riskLevel: RiskLevel,
  now: number = Date.now(),
  budgetPath?: string,
): Promise<BudgetPollSyncResult> {
  const initialPersisted = await readBudget(budgetPath);
  if (initialPersisted !== null) {
    const candidate = new Budget(initialPersisted);
    const candidateExpired = candidate.expireLeases(now);
    const candidateCapChanged = candidate.adjustCap(riskLevel, now);
    if (candidateExpired.length === 0 && !candidateCapChanged && budgetDataEqual(initialPersisted, candidate.getData())) {
      return {
        budget: candidate,
        written: false,
        expired: [],
        capChanged: false,
      };
    }
  }

  let expired: BudgetLease[] = [];
  let capChanged = false;
  let written = false;

  const budget = await withBudgetLock(async () => {
    const persisted = await readBudget(budgetPath);
    const baseData = persisted ?? emptyBudget();
    const b = new Budget(baseData);
    expired = b.expireLeases(now);
    capChanged = b.adjustCap(riskLevel, now);
    const nextData = b.getData();

    if (persisted === null || expired.length > 0 || capChanged || !budgetDataEqual(persisted, nextData)) {
      await writeBudget(nextData, budgetPath);
      written = true;
    }
    return b;
  }, undefined, budgetPath);

  if (expired.length > 0) {
    for (const lease of expired) {
      await writeJournalEntry({
        timestamp: new Date(now).toISOString(),
        action: 'lease-expired',
        detail: `Lease ${lease.id} expired (${lease.slots} slot(s), reason: "${lease.reason}")`,
      });
    }
  }

  return { budget, written, expired, capChanged };
}

/** Start the watch daemon. Runs forever, polling every 2s. */
export async function startWatchDaemon(opts: Partial<WatchDaemonOptions> = {}): Promise<void> {
  const options = { ...DEFAULT_OPTIONS, ...opts };
  const incidents = new IncidentTracker();
  const logTracker = new LogActivityTracker();

  // Tracking state across polls
  const daemonStartedAt = new Date().toISOString();
  let pollCount = 0;
  let processFirstSeenAt: number | null = null;
  let compositeQuietSince: number | null = null;
  let previousAttention: Attention | undefined;

  const log = (msg: string) => {
    const ts = new Date().toISOString().substring(11, 19);
    console.log(`[guardian ${ts}] ${msg}`);
  };

  log('Watch daemon starting...');
  log(`Hang timeout: ${options.hangTimeoutSeconds}s | Auto-fix: ${options.autoFix}`);
  log(`Grace window: ${THRESHOLDS.graceWindowSeconds}s | Critical after: ${THRESHOLDS.criticalAfterSeconds}s`);

  let pollInProgress = false;

  const interval = setInterval(async () => {
    if (pollInProgress) return; // Prevent overlapping polls
    pollInProgress = true;
    pollCount++;
    try {
      // Collect signals using incremental log tracking (full scan on start/change/reconcile)
      const now = Date.now();
      const claudePath = getClaudeProjectsPath();
      const diskFreeGB = await getDiskFreeGB(homedir());
      const logSummary = await logTracker.poll(claudePath, now);
      const claudeLogSizeMB = bytesToMB(logSummary.totalBytes);

      const { processes, enumerationError } = await findClaudeProcesses();
      const activity = await checkActivitySignals(processes, enumerationError, logSummary);

      // Track process age (grace window)
      if (processes.length > 0 && processFirstSeenAt === null) {
        processFirstSeenAt = now;
      } else if (processes.length === 0) {
        processFirstSeenAt = null;
        compositeQuietSince = null;
      }
      const processAgeSeconds = processFirstSeenAt
        ? Math.max(0, Math.round((now - processFirstSeenAt) / 1000))
        : 0;

      // Track composite quiet duration
      const logQuiet = activity.logLastModifiedSecondsAgo < 0 ||
        activity.logLastModifiedSecondsAgo > options.hangTimeoutSeconds;
      const cpuLow = !activity.cpuActive;
      const compositeQuiet = logQuiet && cpuLow;

      if (compositeQuiet) {
        if (compositeQuietSince === null) {
          compositeQuietSince = now;
        }
      } else {
        compositeQuietSince = null;
      }
      const compositeQuietSeconds = compositeQuietSince
        ? Math.max(0, Math.round((now - compositeQuietSince) / 1000))
        : 0;

      // Assess risk with composite signals
      const hangRisk = assessHangRisk(
        processes, activity, diskFreeGB,
        options.hangTimeoutSeconds,
        processAgeSeconds,
        compositeQuietSeconds,
      );
      const actions = recommendActions(hangRisk);

      // Update incident tracker
      const reason = hangRisk.reasons.join('; ') || 'healthy';
      const incident = await incidents.update(hangRisk.level, reason);

      // Bundle capture: exactly once per incident, on first critical
      if (incidents.shouldCaptureBundle(processes.map(p => p.pid))) {
        log('CRITICAL — capturing diagnostics bundle (once per incident)...');
        try {
          const bundle = await generateBundle();
          incidents.markBundleCaptured(bundle.zipPath, processes.map(p => p.pid));
          log(`Bundle saved: ${bundle.zipPath}`);
          await writeJournalEntry({
            timestamp: new Date().toISOString(),
            action: 'auto-bundle',
            target: bundle.zipPath,
            detail: `Incident ${incident?.id}: ${reason}`,
          });
        } catch (err) {
          log(`Failed to create bundle: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // Auto-fix on low disk
      if (hangRisk.diskLow && options.autoFix) {
        log('Low disk detected with auto-fix enabled. Running aggressive preflight...');
        const fixActions = await fixLogs(DEFAULT_CONFIG, true);
        if (fixActions.length > 0) {
          logTracker.invalidate();
          log(`Fixed ${fixActions.length} items.`);
        }
      }

      // Budget cap adjustment (skips lock + disk write when persisted state is unchanged)
      const { budget, expired, capChanged } = await syncBudgetForPoll(hangRisk.level, now);
      if (expired.length > 0 && options.verbose) {
        log(`${expired.length} lease(s) expired`);
      }
      if (capChanged && options.verbose) {
        log(`Budget cap changed to ${budget.currentCap} (risk=${hangRisk.level})`);
      }

      // Handle counts (best-effort; skip PIDs already populated by batched findClaudeProcesses).
      const pidsNeedingHandles = processes
        .filter(p => p.handleCount === undefined)
        .map(p => p.pid);
      if (pidsNeedingHandles.length > 0) {
        const handleResults = await getHandleCounts(pidsNeedingHandles);
        for (const hc of handleResults) {
          const proc = processes.find(p => p.pid === hc.pid);
          if (proc) proc.handleCount = hc.count;
        }
      }

      // Compute attention (preserving `since` when level unchanged)
      const attention = computeAttention(hangRisk, budget.summarize(now), incidents.getActive(), previousAttention);
      previousAttention = attention;

      // Persist state (locked to prevent partial reads during MCP access)
      await withStateLock(async () => {
        const active = incidents.getActive();
        if (active && !active.bundleCaptured) {
          try {
            const existing = await readState();
            if (existing?.activeIncident?.id === active.id && existing.activeIncident.bundleCaptured) {
              incidents.markBundleCaptured(
                existing.activeIncident.bundlePath ?? '',
                processes.map(p => p.pid),
              );
            }
          } catch {
            // Best-effort sync of external bundle capture
          }
        }
        const state: GuardianState = {
          updatedAt: new Date().toISOString(),
          daemonRunning: true,
          daemonPid: process.pid,
          claudeProcesses: processes,
          activity,
          hangRisk,
          recommendedActions: actions,
          diskFreeGB: Math.round(diskFreeGB * 100) / 100,
          claudeLogSizeMB,
          activeIncident: incidents.getActive(),
          processAgeSeconds,
          compositeQuietSeconds,
          budgetSummary: budget.summarize(now),
          attention,
          daemonStartedAt,
          pollCount,
        };
        await writeState(state);
      });

      if (options.verbose && processes.length > 0) {
        log(`${processes.length} procs | risk=${hangRisk.level} | grace=${hangRisk.graceRemainingSeconds}s | quiet=${compositeQuietSeconds}s | incident=${incident?.id ?? 'none'}`);
      }
    } catch (err) {
      if (options.verbose) {
        log(`Poll error: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      pollInProgress = false;
    }
  }, THRESHOLDS.watchdogPollMs);

  // Graceful shutdown
  const shutdown = () => {
    log('Shutting down...');
    clearInterval(interval);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await new Promise(() => {}); // Never resolves
}
