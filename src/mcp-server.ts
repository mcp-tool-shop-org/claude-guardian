import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { collectLogSnapshot, scanLogs, fixLogs, formatPreflightReport, formatFixReport, healthBanner, type LogSnapshot } from './log-manager.js';
import { generateBundle, formatDoctorReport } from './doctor.js';
import { getDiskFreeGB, bytesToMB } from './fs-utils.js';
import { getClaudeProjectsPath, getGuardianDataPath, DEFAULT_CONFIG } from './defaults.js';
import { findClaudeProcesses, checkActivitySignals, assessHangRisk, recommendActions } from './process-monitor.js';
import { readState, writeState, withStateLock, isStateFresh, computeAttention, type GuardianState } from './state.js';
import { readBudget, writeBudget, emptyBudget, withBudgetLock } from './budget-store.js';
import { Budget } from './budget.js';
import { generateRecoveryPlan, formatRecoveryPlan } from './recovery-plan.js';
import { GuardianError, wrapError } from './errors.js';
import { probePort, PROBE_DEFAULTS } from './port-probe.js';
import { classifyProject } from './project-classify.js';
import { homedir } from 'os';

/** Throw a structured CANCELLED error if the MCP request's AbortSignal has fired. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new GuardianError(
      'CANCELLED',
      'Operation cancelled by client.',
      'Retry the tool call if you still need the result.',
    );
  }
}

/** Wrap an MCP tool handler so thrown errors become structured text, never stack traces. */
function mcpResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function mcpError(err: unknown, fallbackHint: string) {
  const ge = err instanceof GuardianError
    ? err
    : wrapError(err, 'UNKNOWN', fallbackHint);
  return { content: [{ type: 'text' as const, text: ge.toMcpText() }], isError: true as const };
}

/** Create and configure the MCP server with all guardian tools. */
export function createMcpServer(): McpServer {
  const server = new McpServer(
    {
      name: 'claude-guardian',
      version: '1.2.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  // === guardian_status ===
  server.registerTool('guardian_status', {
    title: 'Guardian Status',
    description:
      'Returns current health status: disk free space, Claude log sizes, and a one-line health banner. ' +
      'Use this to check environment health before or during long tasks.',
    annotations: {
      // NOT read-only: the live path shells out to ps/pgrep/powershell/df via
      // findClaudeProcesses + getDiskFreeGB. It changes nothing (no writes, no state
      // mutation) and inspects only the local machine, so it is non-destructive,
      // idempotent, and closed-world.
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }, async (extra) => {
    try {
      throwIfAborted(extra?.signal);
      // Try reading fresh state from the watch daemon first
      const state = await readState();
      throwIfAborted(extra?.signal);
      if (state && isStateFresh(state)) {
        return mcpResult(formatStatus(state));
      }

      // No daemon — do a single-pass live scan with default composite values
      const claudePath = getClaudeProjectsPath();
      const diskFreeGB = await getDiskFreeGB(homedir());
      throwIfAborted(extra?.signal);
      const snapshot = await collectLogSnapshot(claudePath);
      throwIfAborted(extra?.signal);
      const claudeLogSizeMB = bytesToMB(snapshot.totalBytes);

      const { processes } = await findClaudeProcesses();
      throwIfAborted(extra?.signal);
      const activity = await checkActivitySignals(processes, null, snapshot);

      // Without the daemon we can't track process age or composite quiet duration,
      // so we use safe defaults (grace=0, quiet=0) — risk will be ok.
      const hangRisk = assessHangRisk(
        processes, activity, diskFreeGB,
        DEFAULT_CONFIG.hangNoActivitySeconds,
        0, // processAgeSeconds — unknown without daemon
        0, // compositeQuietSeconds — unknown without daemon
      );
      const actions = recommendActions(hangRisk);

      const scan = await scanLogs(DEFAULT_CONFIG, snapshot, diskFreeGB);

      const liveState: GuardianState = {
        updatedAt: new Date().toISOString(),
        daemonRunning: false,
        daemonPid: null,
        claudeProcesses: processes,
        activity,
        hangRisk,
        recommendedActions: actions,
        diskFreeGB: Math.round(diskFreeGB * 100) / 100,
        claudeLogSizeMB,
        activeIncident: null,
        processAgeSeconds: 0,
        compositeQuietSeconds: 0,
        budgetSummary: null,
        attention: computeAttention(hangRisk, null, null),
        daemonStartedAt: null,
        pollCount: 0,
      };

      return mcpResult(formatStatus(liveState) + '\n\n' + formatPreflightReport(scan));
    } catch (err) {
      return mcpError(err, 'Run `claude-guardian status` from CLI for more detail.');
    }
  });

  // === guardian_preflight_fix ===
  server.registerTool('guardian_preflight_fix', {
    title: 'Guardian Preflight Fix',
    description:
      'Scans Claude project logs and automatically rotates/trims oversized files. ' +
      'Safe and reversible — old logs are gzipped, large files are trimmed to last N lines. ' +
      'Use this when guardian_status shows warnings or before starting intensive work.',
    inputSchema: {
      aggressive: z.boolean().optional().describe(
        'Enable aggressive mode: shorter retention, lower thresholds. Auto-enabled when disk is low.'
      ),
    },
    annotations: {
      // Mutates the filesystem via fixLogs: gzips/trims oversized files in place, unlinks/rm
      // stale sessions, and appends the journal (plus a getDiskFreeGB subprocess). Destructive
      // (deletes/trims), not idempotent (repeated runs keep rotating as logs grow), local-only.
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  }, async ({ aggressive }, extra) => {
    try {
      throwIfAborted(extra?.signal);
      // af37f477: collect one snapshot + diskFreeGB for scanBefore and fixLogs,
      // and skip the post-fix rescan on no-op runs where nothing was mutated.
      const claudePath = getClaudeProjectsPath();
      const diskFreeGB = await getDiskFreeGB(claudePath);
      throwIfAborted(extra?.signal);
      const snapshot = await collectLogSnapshot(claudePath);
      throwIfAborted(extra?.signal);
      const scanBefore = await scanLogs(DEFAULT_CONFIG, snapshot, diskFreeGB);
      throwIfAborted(extra?.signal);
      const fixActions = await fixLogs(DEFAULT_CONFIG, aggressive ?? false, snapshot, diskFreeGB);
      throwIfAborted(extra?.signal);
      const mutated = fixActions.some((a) => a.type !== 'warning');
      const scanAfter = mutated ? await scanLogs(DEFAULT_CONFIG) : scanBefore;

      const report = formatFixReport(fixActions);
      const bannerBefore = healthBanner(scanBefore);
      const bannerAfter = healthBanner(scanAfter);

      return mcpResult(`Before: ${bannerBefore}\nAfter:  ${bannerAfter}\n\n${report}`);
    } catch (err) {
      return mcpError(err, 'Check disk permissions. Try `claude-guardian preflight --fix` from CLI.');
    }
  });

  // === guardian_doctor ===
  server.registerTool('guardian_doctor', {
    title: 'Guardian Doctor',
    description:
      'Generates a full diagnostics bundle (zip) containing system info, log tails, ' +
      'file size reports, and the guardian action journal. Returns the bundle path and a summary report. ' +
      'Use this when something has gone wrong and you need evidence.',
    inputSchema: {
      outputPath: z.string().optional().describe(
        'Custom output path for the zip bundle (must be a new .zip file inside ~/.claude-guardian). Defaults to ~/.claude-guardian/bundle-<timestamp>.zip'
      ),
    },
    annotations: {
      // Writes a new diagnostics zip via generateBundle (mkdir + open 'wx') and shells
      // out (getDiskFreeGB, findClaudeProcesses, getHandleCounts). Additive — it creates a new
      // bundle rather than mutating existing data — but each call emits another file, so it is
      // not idempotent. Local-only.
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  }, async ({ outputPath }, extra) => {
    try {
      throwIfAborted(extra?.signal);
      const bundle = await generateBundle(outputPath, {
        allowedRoot: getGuardianDataPath(),
        rootLabel: 'the guardian data directory',
        requireZip: true,
      });
      throwIfAborted(extra?.signal);
      const report = formatDoctorReport(bundle.summary);
      return mcpResult(`Bundle saved: ${bundle.zipPath}\n\n${report}`);
    } catch (err) {
      return mcpError(err, 'Check disk space. Try `claude-guardian doctor` from CLI.');
    }
  });

  // === guardian_nudge ===
  server.registerTool('guardian_nudge', {
    title: 'Guardian Nudge',
    description:
      'Deterministic "do the safe things" action. If logs/disk thresholds breached, runs preflight fix. ' +
      'If warn/critical with no bundle yet, captures diagnostics. ' +
      'Returns what changed and what to do next. Never kills processes or restarts.',
    annotations: {
      // May remediate: runs fixLogs (delete/trim files) and/or captures a bundle, and shells
      // out in the live path. Destructive when it trims/cleans logs; not idempotent (it acts on
      // current state); local-only.
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  }, async (extra) => {
    try {
      throwIfAborted(extra?.signal);
      // Get current state (daemon or live)
      const state = await readState();
      throwIfAborted(extra?.signal);
      let effectiveState: GuardianState;
      let liveSnapshot: LogSnapshot | undefined;
      let liveDiskFreeGB: number | undefined;

      if (state && isStateFresh(state)) {
        effectiveState = state;
      } else {
        // Build live state with a single-pass log snapshot
        const claudePath = getClaudeProjectsPath();
        const diskFreeGB = await getDiskFreeGB(homedir());
        throwIfAborted(extra?.signal);
        const snapshot = await collectLogSnapshot(claudePath);
        liveSnapshot = snapshot;
        liveDiskFreeGB = diskFreeGB;
        throwIfAborted(extra?.signal);
        const claudeLogSizeMB = bytesToMB(snapshot.totalBytes);
        const { processes } = await findClaudeProcesses();
        throwIfAborted(extra?.signal);
        const activity = await checkActivitySignals(processes, null, snapshot);
        const hangRisk = assessHangRisk(
          processes, activity, diskFreeGB,
          DEFAULT_CONFIG.hangNoActivitySeconds, 0, 0,
        );
        effectiveState = {
          updatedAt: new Date().toISOString(),
          daemonRunning: false,
          daemonPid: null,
          claudeProcesses: processes,
          activity,
          hangRisk,
          recommendedActions: recommendActions(hangRisk),
          diskFreeGB: Math.round(diskFreeGB * 100) / 100,
          claudeLogSizeMB,
          activeIncident: null,
          processAgeSeconds: 0,
          compositeQuietSeconds: 0,
          budgetSummary: null,
          attention: computeAttention(hangRisk, null, null),
          daemonStartedAt: null,
          pollCount: 0,
        };
      }

      const actions: string[] = [];

      // 1. Logs/disk threshold check
      if (effectiveState.hangRisk.diskLow || effectiveState.claudeLogSizeMB > DEFAULT_CONFIG.maxProjectLogDirMB) {
        const fixActions = await fixLogs(
          DEFAULT_CONFIG,
          effectiveState.hangRisk.diskLow,
          liveSnapshot,
          liveDiskFreeGB,
        );
        if (fixActions.length > 0) {
          actions.push(`Preflight fix: ${fixActions.length} items repaired`);
        }
      }

      // 2. Bundle capture for active incident without bundle (deduplicated across processes)
      if (effectiveState.activeIncident &&
          (effectiveState.hangRisk.level === 'warn' || effectiveState.hangRisk.level === 'critical') &&
          !effectiveState.activeIncident.bundleCaptured) {
        const incidentId = effectiveState.activeIncident.id;
        const alreadyCaptured = await withStateLock(async () => {
          const latest = await readState();
          return Boolean(latest?.activeIncident?.id === incidentId && latest.activeIncident.bundleCaptured);
        });
        if (!alreadyCaptured) {
          try {
            const bundle = await generateBundle();
            actions.push(`Doctor bundle saved: ${bundle.zipPath}`);
            await withStateLock(async () => {
              const latest = await readState();
              if (latest?.activeIncident?.id === incidentId && !latest.activeIncident.bundleCaptured) {
                latest.activeIncident.bundleCaptured = true;
                latest.activeIncident.bundlePath = bundle.zipPath;
                await writeState(latest);
              }
            });
          } catch (err) {
            actions.push(`Doctor bundle failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      // 3. No-op
      if (actions.length === 0) {
        return mcpResult('All clear. No actions needed.');
      }

      // 4. Operator script
      return mcpResult(formatNudgeReport(actions, effectiveState));
    } catch (err) {
      return mcpError(err, 'Nudge failed. Try `guardian_status` to check state.');
    }
  });

  // === guardian_budget_get ===
  server.registerTool('guardian_budget_get', {
    title: 'Guardian Budget Get',
    description:
      'Returns the current concurrency budget: cap, slots in use, available slots, and active leases. ' +
      'Use this before starting heavy work to check if capacity is available.',
    annotations: {
      // Pure read: reads budget.json and summarizes. expireLeases() runs in memory only and is
      // never persisted here (no writeBudget), and there is no subprocess or network. The only
      // disk touch is readBudget's defensive backup of an already-corrupt file. Local-only.
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }, async (extra) => {
    try {
      throwIfAborted(extra?.signal);
      const data = await readBudget();
      throwIfAborted(extra?.signal);
      if (!data) {
        return mcpResult('Budget not initialized. No daemon running and no previous budget state.');
      }
      const budget = new Budget(data);
      budget.expireLeases();
      const s = budget.summarize();

      const lines: string[] = [];
      lines.push(`Budget: cap=${s.currentCap}/${s.baseCap} | in-use=${s.slotsInUse} | available=${s.slotsAvailable}`);
      lines.push(`Active leases: ${s.activeLeases}`);
      if (s.capSetByRisk) {
        lines.push(`Cap reduced by: ${s.capSetByRisk}`);
      }
      if (s.hysteresisRemainingSeconds > 0) {
        lines.push(`Recovery in: ${s.hysteresisRemainingSeconds}s`);
      }
      if (data.leases.length > 0) {
        lines.push('');
        for (const l of data.leases) {
          const expiresIn = Math.max(0, Math.round((new Date(l.expiresAt).getTime() - Date.now()) / 1000));
          lines.push(`  ${l.id}: ${l.slots} slot(s) — "${l.reason}" (expires in ${expiresIn}s)`);
        }
      }

      return mcpResult(lines.join('\n'));
    } catch (err) {
      return mcpError(err, 'Budget file may be corrupt. Try `claude-guardian budget show` from CLI.');
    }
  });

  // === guardian_budget_acquire ===
  server.registerTool('guardian_budget_acquire', {
    title: 'Guardian Budget Acquire',
    description:
      'Acquire concurrency slots before starting heavy work. Returns granted/denied with lease ID. ' +
      'Release the lease when done with guardian_budget_release.',
    inputSchema: {
      slots: z.number().int().min(1).describe('Number of concurrency slots to acquire'),
      ttlSeconds: z.number().int().min(1).default(120).describe('Lease time-to-live in seconds (default: 120)'),
      reason: z.string().default('mcp-acquire').describe('Why you need the slots'),
    },
    annotations: {
      // Writes budget.json via writeBudget (adds a lease — additive, not destructive). Each
      // grant mints a new lease id and consumes slots, so repeated calls are NOT idempotent.
      // Local state only.
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  }, async ({ slots, ttlSeconds, reason }, extra) => {
    try {
      throwIfAborted(extra?.signal);
      return await withBudgetLock(async () => {
        throwIfAborted(extra?.signal);
        const data = await readBudget() ?? emptyBudget();
        throwIfAborted(extra?.signal);
        const budget = new Budget(data);
        budget.expireLeases();
        const result = budget.acquire(slots, ttlSeconds, reason);
        await writeBudget(budget.getData());

        if (result.granted) {
          return mcpResult(`Granted: lease=${result.lease!.id} | slots=${result.lease!.slots} | ttl=${ttlSeconds}s\nBudget: ${result.slotsInUse}/${result.currentCap} in use | ${result.slotsAvailable} available`);
        }

        return mcpResult(`Denied: ${result.reason}\nBudget: ${result.slotsInUse}/${result.currentCap} in use | ${result.slotsAvailable} available`);
      });
    } catch (err) {
      return mcpError(err, 'Budget acquire failed. Check disk space and permissions.');
    }
  });

  // === guardian_budget_release ===
  server.registerTool('guardian_budget_release', {
    title: 'Guardian Budget Release',
    description:
      'Release a concurrency lease by ID. Call this when you finish heavy work to free slots for others.',
    inputSchema: {
      leaseId: z.string().describe('The lease ID returned by guardian_budget_acquire'),
    },
    annotations: {
      // Writes budget.json via writeBudget (removes a lease). Releasing the same leaseId again
      // is a no-op, so it IS idempotent; it frees a cooperative slot rather than destroying
      // data, so it is non-destructive. Local state only.
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }, async ({ leaseId }, extra) => {
    try {
      throwIfAborted(extra?.signal);
      return await withBudgetLock(async () => {
        throwIfAborted(extra?.signal);
        const data = await readBudget();
        throwIfAborted(extra?.signal);
        if (!data) {
          return mcpResult('Budget not initialized. Nothing to release.');
        }
        const budget = new Budget(data);
        const released = budget.release(leaseId);
        await writeBudget(budget.getData());

        if (released) {
          const s = budget.summarize();
          return mcpResult(`Released: lease=${leaseId}\nBudget: ${s.slotsInUse}/${s.currentCap} in use | ${s.slotsAvailable} available`);
        }

        return mcpResult(`Lease ${leaseId} not found. It may have already expired or been released.`);
      });
    } catch (err) {
      return mcpError(err, 'Budget release failed. Check disk space and permissions.');
    }
  });

  // === guardian_recovery_plan ===
  server.registerTool('guardian_recovery_plan', {
    title: 'Guardian Recovery Plan',
    description:
      'Returns a deterministic step-by-step recovery plan based on current signals. ' +
      'Each step names the exact MCP tool to call. Never auto-restarts or kills processes.',
    annotations: {
      // NOT read-only: the live path shells out to ps/pgrep/powershell/df via
      // findClaudeProcesses + getDiskFreeGB. It only produces a plan (no writes, no state
      // mutation) and inspects only the local machine, so it is non-destructive, idempotent,
      // and closed-world.
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }, async (extra) => {
    try {
      throwIfAborted(extra?.signal);
      // Get current state (daemon or live)
      const state = await readState();
      throwIfAborted(extra?.signal);
      let effectiveState: GuardianState;

      if (state && isStateFresh(state)) {
        effectiveState = state;
      } else {
        const claudePath = getClaudeProjectsPath();
        const diskFreeGB = await getDiskFreeGB(homedir());
        throwIfAborted(extra?.signal);
        const snapshot = await collectLogSnapshot(claudePath);
        throwIfAborted(extra?.signal);
        const claudeLogSizeMB = bytesToMB(snapshot.totalBytes);
        const { processes } = await findClaudeProcesses();
        throwIfAborted(extra?.signal);
        const activity = await checkActivitySignals(processes, null, snapshot);
        const hangRisk = assessHangRisk(
          processes, activity, diskFreeGB,
          DEFAULT_CONFIG.hangNoActivitySeconds, 0, 0,
        );
        effectiveState = {
          updatedAt: new Date().toISOString(),
          daemonRunning: false,
          daemonPid: null,
          claudeProcesses: processes,
          activity,
          hangRisk,
          recommendedActions: recommendActions(hangRisk),
          diskFreeGB: Math.round(diskFreeGB * 100) / 100,
          claudeLogSizeMB,
          activeIncident: null,
          processAgeSeconds: 0,
          compositeQuietSeconds: 0,
          budgetSummary: null,
          attention: computeAttention(hangRisk, null, null),
          daemonStartedAt: null,
          pollCount: 0,
        };
      }

      const plan = generateRecoveryPlan(effectiveState);
      return mcpResult(formatRecoveryPlan(plan));
    } catch (err) {
      return mcpError(err, 'Recovery plan generation failed. Try `guardian_status` first.');
    }
  });

  // === guardian_preview_ready ===
  server.registerTool('guardian_preview_ready', {
    title: 'Guardian Preview Ready',
    description:
      'Polls a localhost port until the dev server responds, then confirms readiness. ' +
      'Call this AFTER preview_start and BEFORE preview_snapshot to avoid chrome-error:// ' +
      'race conditions. Returns when the server is reachable or after timeout.',
    inputSchema: {
      port: z.number().int().min(1).max(65535).describe('Port to check'),
      timeoutMs: z.number().int().min(1000).max(120000).default(PROBE_DEFAULTS.timeoutMs)
        .describe('Max wait time in ms (default: 30000)'),
      httpPath: z.string().optional()
        .describe('Optional HTTP path to GET after TCP connects (e.g., "/")'),
    },
    annotations: {
      // Read-only: only probes a port over TCP/HTTP via probePort — no subprocess, no writes,
      // no state mutation. Open-world: it reaches an external network endpoint (the dev server).
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  }, async ({ port, timeoutMs, httpPath }, extra) => {
    try {
      throwIfAborted(extra?.signal);
      const result = await probePort({ port, timeoutMs, httpPath, signal: extra?.signal });
      throwIfAborted(extra?.signal);
      if (result.reachable) {
        const lines = [
          `Server is ready on port ${port} (${result.elapsedMs}ms, ${result.attempts} attempt${result.attempts > 1 ? 's' : ''}).`,
          'Safe to proceed with preview_snapshot or preview_screenshot.',
        ];
        if (result.httpStatus) {
          lines.push(`HTTP status: ${result.httpStatus}`);
        }
        return mcpResult(lines.join('\n'));
      }
      return {
        content: [{
          type: 'text' as const,
          text:
            `Server did not respond on port ${port} within ${timeoutMs}ms (${result.attempts} attempts).\n` +
            `${result.error ?? 'Unknown error'}\n\n` +
            'Suggestions:\n' +
            '  1. Check preview_logs for startup errors\n' +
            '  2. The dev server may need more time — try a longer timeout\n' +
            '  3. Consider preview_stop and restarting the dev server',
        }],
        isError: true as const,
      };
    } catch (err) {
      return mcpError(err, 'Port probe failed. Check that the port number is correct.');
    }
  });

  // === guardian_preview_recover ===
  server.registerTool('guardian_preview_recover', {
    title: 'Guardian Preview Recover',
    description:
      'Diagnoses a stuck preview session and returns step-by-step recovery guidance. ' +
      'Checks if the server port is actually listening, classifies the project type, ' +
      'and recommends specific tool calls to recover. Use when preview is stuck or unresponsive.',
    inputSchema: {
      port: z.number().int().min(1).max(65535).describe('The preview port to check'),
      projectDir: z.string().optional()
        .describe('Project directory to classify (helps skip preview for non-web projects)'),
    },
    annotations: {
      // Read-only: classifies a project by reading files (classifyProject) and probes a port
      // (probePort) — no subprocess, no writes, no state mutation. Open-world: it reaches an
      // external network endpoint (the dev server).
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  }, async ({ port, projectDir }, extra) => {
    try {
      throwIfAborted(extra?.signal);
      const lines: string[] = [];

      // 1. Classify the project if a directory is provided
      if (projectDir) {
        const classification = await classifyProject(projectDir);
        throwIfAborted(extra?.signal);
        lines.push(`Project type: ${classification.kind} (confidence: ${classification.confidence})`);
        lines.push(`Markers: ${classification.markers.join(', ') || 'none'}`);
        lines.push('');

        if (!classification.isWeb) {
          lines.push('This is NOT a web project. Preview verification is not applicable.');
          lines.push('');
          lines.push('For this project type, verify with:');
          if (classification.kind === 'desktop') {
            lines.push('  - Build check: dotnet build / cargo check / npm run build');
            lines.push('  - Test suite: dotnet test / cargo test / npm test');
          } else if (classification.kind === 'cli') {
            lines.push('  - Test suite: npm test / pytest / cargo test');
            lines.push('  - Type check: tsc --noEmit / mypy / cargo check');
          } else {
            lines.push('  - Run the project-specific build and test commands');
          }
          lines.push('');
          lines.push('Skip preview_start, preview_snapshot, and the verification workflow.');
          return mcpResult(lines.join('\n'));
        }

        if (classification.devPort && classification.devPort !== port) {
          lines.push(`Note: detected dev port is ${classification.devPort} but you're checking port ${port}.`);
          lines.push('');
        }
      }

      // 2. Quick port probe (3s timeout — just checking current state)
      const probeResult = await probePort({
        port,
        timeoutMs: PROBE_DEFAULTS.quickTimeoutMs,
        httpPath: '/',
        signal: extra?.signal,
      });
      throwIfAborted(extra?.signal);

      if (probeResult.reachable) {
        lines.push(`Server IS running on port ${port} (HTTP ${probeResult.httpStatus}).`);
        lines.push('The browser is likely stuck on chrome-error:// from a previous failed navigation.');
        lines.push('');
        lines.push('Recovery steps:');
        lines.push('  1. Call preview_stop to tear down the stuck session');
        lines.push('  2. Call preview_start to launch a fresh session');
        lines.push('  3. Call guardian_preview_ready to wait for readiness');
        lines.push('  4. Then proceed with preview_snapshot');
      } else {
        lines.push(`No server detected on port ${port}.`);
        lines.push('');
        lines.push('Possible causes:');
        lines.push('  - Dev server crashed or was never started');
        lines.push('  - Server is still booting (try guardian_preview_ready with longer timeout)');
        lines.push('  - Wrong port number');
        lines.push('');
        lines.push('Recovery steps:');
        lines.push('  1. Check preview_logs for error output');
        lines.push('  2. Call preview_stop to clean up');
        lines.push('  3. Restart the dev server with preview_start');
        lines.push('  4. Call guardian_preview_ready with timeoutMs=60000 for slow servers');
      }

      return mcpResult(lines.join('\n'));
    } catch (err) {
      return mcpError(err, 'Preview recovery check failed. Try guardian_status for general health.');
    }
  });

  return server;
}

/** Format the nudge action report with next-step guidance. */
function formatNudgeReport(actions: string[], state: GuardianState): string {
  const lines: string[] = [];
  lines.push('Guardian Nudge — actions taken:');
  for (const a of actions) {
    lines.push(`  - ${a}`);
  }
  lines.push('');

  // Next-step recommendations
  lines.push('Next steps:');
  if (state.hangRisk.level === 'critical') {
    lines.push('  - Risk is CRITICAL: consider restarting Claude Code if no recovery in 2 minutes');
    lines.push('  - Reduce concurrency immediately');
  } else if (state.hangRisk.level === 'warn') {
    lines.push('  - Risk is WARN: reduce concurrency to prevent escalation');
    lines.push('  - Monitor with guardian_status');
  } else {
    lines.push('  - Continue monitoring with guardian_status');
  }

  if (state.budgetSummary) {
    lines.push(`  - Budget cap: ${state.budgetSummary.currentCap}/${state.budgetSummary.baseCap} (${state.budgetSummary.slotsAvailable} available)`);
  }

  return lines.join('\n');
}

/** Format full status from state (works for both daemon and live). */
function formatStatus(state: GuardianState): string {
  const lines: string[] = [];

  // Banner line
  lines.push(formatBanner(state));
  lines.push('');

  // Daemon status
  if (state.daemonRunning) {
    const parts = [`active (PID ${state.daemonPid})`];
    if (state.daemonStartedAt) {
      const uptimeS = Math.round((Date.now() - new Date(state.daemonStartedAt).getTime()) / 1000);
      parts.push(`uptime ${fmtUptime(uptimeS)}`);
    }
    if (state.pollCount > 0) {
      parts.push(`polls=${state.pollCount}`);
    }
    lines.push(`Daemon: ${parts.join(' | ')}`);
  } else {
    lines.push('Daemon: inactive (run `claude-guardian watch` for continuous monitoring)');
  }
  lines.push('');

  // Process info
  if (state.claudeProcesses.length > 0) {
    lines.push(`Claude processes: ${state.claudeProcesses.length}`);
    for (const p of state.claudeProcesses) {
      let line = `  PID ${p.pid} (${p.name}): CPU ${p.cpuPercent}% | RAM ${p.memoryMB}MB`;
      if (p.handleCount != null) {
        line += ` | handles=${p.handleCount}`;
      }
      line += ` | up ${fmtUptime(p.uptimeSeconds)}`;
      lines.push(line);
    }
  } else {
    lines.push('Claude processes: none detected');
  }
  lines.push('');

  // Composite signals
  lines.push('Signals:');
  lines.push(`  Log activity: ${state.activity.logLastModifiedSecondsAgo >= 0 ? state.activity.logLastModifiedSecondsAgo + 's ago' : 'unknown'}`);
  lines.push(`  CPU active: ${state.activity.cpuActive ? 'yes' : 'no'}`);
  lines.push(`  Sources: ${state.activity.sources.join(', ') || 'none'}`);
  if (state.hangRisk.graceRemainingSeconds > 0) {
    lines.push(`  Grace remaining: ${state.hangRisk.graceRemainingSeconds}s`);
  }
  lines.push(`  Composite quiet: ${state.compositeQuietSeconds}s`);
  lines.push('');

  // Risk
  lines.push(`Hang risk: ${state.hangRisk.level.toUpperCase()}`);
  if (state.hangRisk.reasons.length > 0) {
    for (const r of state.hangRisk.reasons) {
      lines.push(`  - ${r}`);
    }
  }
  lines.push('');

  // Incident
  if (state.activeIncident) {
    const i = state.activeIncident;
    lines.push(`Incident: ${i.id} (${i.peakLevel}) — ${i.reason}`);
    lines.push(`  Started: ${i.startedAt}`);
    lines.push(`  Bundle captured: ${i.bundleCaptured ? 'yes' : 'no'}`);
    if (i.bundlePath) {
      lines.push(`  Bundle: ${i.bundlePath}`);
    }
  } else {
    lines.push('Incident: none');
  }
  lines.push('');

  // Budget
  if (state.budgetSummary) {
    const b = state.budgetSummary;
    lines.push(`Budget: cap=${b.currentCap}/${b.baseCap} | in-use=${b.slotsInUse} | available=${b.slotsAvailable} | leases=${b.activeLeases}`);
    if (b.capSetByRisk) {
      lines.push(`  Reduced by: ${b.capSetByRisk}`);
    }
    if (b.hysteresisRemainingSeconds > 0) {
      lines.push(`  Recovery in: ${b.hysteresisRemainingSeconds}s`);
    }
  } else {
    lines.push('Budget: not initialized');
  }
  lines.push('');

  // Attention
  lines.push(`Attention: ${state.attention.level.toUpperCase()} — ${state.attention.reason}`);
  if (state.attention.level !== 'none' && state.attention.recommendedActions.length > 0) {
    for (const a of state.attention.recommendedActions) {
      lines.push(`  - ${a}`);
    }
  }

  return lines.join('\n');
}

/** One-line banner for bug reports. */
export function formatBanner(state: GuardianState): string {
  const parts: string[] = [];
  parts.push(`disk=${round(state.diskFreeGB)}GB`);
  parts.push(`logs=${round(state.claudeLogSizeMB)}MB`);

  if (state.claudeProcesses.length > 0) {
    const totalCpu = state.claudeProcesses.reduce((s, p) => s + p.cpuPercent, 0);
    const totalMem = state.claudeProcesses.reduce((s, p) => s + p.memoryMB, 0);
    parts.push(`procs=${state.claudeProcesses.length}`);
    parts.push(`cpu=${round(totalCpu)}%`);
    parts.push(`rss=${Math.round(totalMem)}MB`);

    // Total handle count (if any process has it)
    const handles = state.claudeProcesses
      .filter(p => p.handleCount != null)
      .reduce((s, p) => s + (p.handleCount ?? 0), 0);
    if (handles > 0) {
      parts.push(`handles=${handles}`);
    }
  }

  parts.push(`quiet=${state.compositeQuietSeconds}s`);
  parts.push(`risk=${state.hangRisk.level}`);
  if (state.attention.level !== 'none') {
    parts.push(`attn=${state.attention.level}`);
  }

  if (state.budgetSummary) {
    parts.push(`cap=${state.budgetSummary.currentCap}/${state.budgetSummary.baseCap}`);
  }

  if (state.activeIncident) {
    parts.push(`incident=${state.activeIncident.id}`);
  }

  if (state.daemonRunning) {
    if (state.daemonStartedAt) {
      const uptimeS = Math.max(0, Math.round((Date.now() - new Date(state.daemonStartedAt).getTime()) / 1000));
      parts.push(`daemon=${fmtUptime(uptimeS)}`);
    } else {
      parts.push('daemon=on');
    }
  }

  return `[guardian] ${parts.join(' | ')}`;
}

function fmtUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins < 60) return `${mins}m ${secs}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${remMins}m`;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Start the MCP server on stdio. */
export async function startMcpServer(): Promise<void> {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
