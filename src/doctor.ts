import { mkdir, lstat, realpath, open, unlink } from 'fs/promises';
import { join, basename, dirname, resolve, normalize, relative, sep, isAbsolute, extname } from 'path';
import { existsSync } from 'fs';
import { ZipArchive } from 'archiver';
import { homedir, platform, release, totalmem, freemem, cpus } from 'os';
import type { PreflightResult } from './types.js';
import { DEFAULT_CONFIG, getClaudeProjectsPath, getGuardianDataPath, getJournalPath, THRESHOLDS } from './defaults.js';
import {
  getDiskFreeGB, bytesToMB, tailFile, readJournal, countJsonlEntries, pathExists,
  type FileWithStats,
} from './fs-utils.js';
import { collectLogSnapshot, scanLogs, type LogSnapshot } from './log-manager.js';
import { findClaudeProcesses, checkActivitySignals, type ClaudeProcess } from './process-monitor.js';
import { getHandleCounts, type HandleCountResult } from './handle-count.js';
import { readState } from './state.js';
import { readIncidentLog } from './incident.js';

export interface DoctorBundle {
  /** Path to the generated zip file. */
  zipPath: string;
  /** Summary data included in the bundle. */
  summary: DoctorSummary;
}

export interface DoctorSummary {
  timestamp: string;
  system: SystemInfo;
  claudeProjects: PreflightResult;
  biggestFiles: Array<{ path: string; sizeMB: number }>;
  journalEntries: number;
  recentJournal: Array<{ timestamp: string; action: string; detail: string }>;
  /** Handle/FD counts for Claude processes at bundle time. */
  handleCounts: HandleCountResult[];
  /** Process snapshot at bundle time. */
  processSnapshot: ProcessSnapshot;
  /** Reconstructed timeline of events. */
  timeline: TimelineEvent[];
}

/** Snapshot of running Claude processes at bundle time. */
export interface ProcessSnapshot {
  timestamp: string;
  processes: Array<{
    pid: number;
    name: string;
    cpuPercent: number;
    memoryMB: number;
    uptimeSeconds: number;
    handleCount: number | null;
  }>;
  activitySignals: {
    logLastModifiedSecondsAgo: number;
    cpuActive: boolean;
    sources: string[];
  };
}

/** A single event in the diagnostic timeline. */
export interface TimelineEvent {
  timestamp: string;
  type: 'risk_change' | 'incident_open' | 'incident_close' | 'bundle_captured' | 'fix_applied' | 'budget_change' | 'journal';
  detail: string;
}

export interface SystemInfo {
  platform: string;
  release: string;
  arch: string;
  totalMemoryGB: number;
  freeMemoryGB: number;
  cpuModel: string;
  cpuCores: number;
  diskFreeGB: number;
  nodeVersion: string;
}

/** Collect system information. */
export function collectSystemInfo(diskFreeGB: number): SystemInfo {
  const cpuInfo = cpus();
  return {
    platform: platform(),
    release: release(),
    arch: process.arch,
    totalMemoryGB: Math.round((totalmem() / (1024 ** 3)) * 100) / 100,
    freeMemoryGB: Math.round((freemem() / (1024 ** 3)) * 100) / 100,
    cpuModel: cpuInfo[0]?.model || 'unknown',
    cpuCores: cpuInfo.length,
    diskFreeGB,
    nodeVersion: process.version,
  };
}

export interface GenerateBundleOptions {
  /** Restrict custom outputPath strictly to this directory (defaults to user home directory). */
  allowedRoot?: string;
  /** Human-readable label for the allowed root used in error messages. */
  rootLabel?: string;
  /** Require custom outputPath to end with .zip (defaults to true). */
  requireZip?: boolean;
  /** Reuse a pre-collected LogSnapshot to avoid rescanning the Claude projects tree. */
  snapshot?: LogSnapshot;
}

function isInsideRoot(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isSameOrInsideRoot(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Resolve the real path of a directory or its nearest existing ancestor. */
async function realpathWithMissingTail(targetPath: string): Promise<{ realPath: string; existingAncestor: string }> {
  const tail: string[] = [];
  let current = resolve(targetPath);

  while (true) {
    try {
      const real = await realpath(current);
      return {
        realPath: tail.length > 0 ? join(real, ...tail.reverse()) : real,
        existingAncestor: real,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }
      const parent = dirname(current);
      if (parent === current) {
        return { realPath: resolve(targetPath), existingAncestor: current };
      }
      tail.push(basename(current));
      current = parent;
    }
  }
}

/** Validate that a path is lexically within the allowed root (defaults to user home directory). */
export function validateOutputPath(
  outputPath: string,
  allowedRoot: string = resolve(homedir()),
  rootLabel: string = 'the user home directory',
): string {
  const root = resolve(allowedRoot);
  if (typeof outputPath !== 'string' || outputPath.trim().length === 0 || outputPath.includes('\0')) {
    throw new Error(`outputPath must be within ${rootLabel} (${root})`);
  }
  const resolved = resolve(normalize(outputPath));
  if (!isInsideRoot(resolved, root)) {
    throw new Error(`outputPath must be within ${rootLabel} (${root})`);
  }
  return resolved;
}

/**
 * Validate a bundle output path against lexical containment, symlink escapes,
 * extension policy, and existing-file overwrite protection.
 */
export async function validateBundleOutputPath(
  outputPath: string,
  options: Pick<GenerateBundleOptions, 'allowedRoot' | 'rootLabel' | 'requireZip'> = {},
): Promise<string> {
  const allowedRoot = resolve(options.allowedRoot ?? homedir());
  const rootLabel = options.rootLabel ?? (options.allowedRoot ? 'the guardian data directory' : 'the user home directory');
  const requireZip = options.requireZip ?? true;

  const resolved = validateOutputPath(outputPath, allowedRoot, rootLabel);

  if (requireZip && extname(resolved).toLowerCase() !== '.zip') {
    throw new Error('outputPath must end with .zip');
  }

  // Reject symlink target and any existing file/dir at the exact target path.
  try {
    const targetStat = await lstat(resolved);
    if (targetStat.isSymbolicLink()) {
      throw new Error(`outputPath must not be a symbolic link: ${resolved}`);
    }
    throw new Error(`outputPath already exists and will not be overwritten: ${resolved}`);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  // Check every path segment strictly beneath allowedRoot for symlinks/junctions
  // (including dangling symlinks that lstat catches even when realpath fails).
  const relFromRoot = relative(allowedRoot, resolved);
  const segments = relFromRoot.split(sep).filter(Boolean);
  let cursor = allowedRoot;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    try {
      const segStat = await lstat(cursor);
      if (segStat.isSymbolicLink()) {
        throw new Error(`outputPath must not traverse symbolic links: ${cursor}`);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        break; // remaining segments do not exist yet
      }
      throw err;
    }
  }

  // Belt-and-suspenders realpath containment check on the resolved target path.
  const { realPath: realRoot } = await realpathWithMissingTail(allowedRoot);
  const { realPath: realParent } = await realpathWithMissingTail(dirname(resolved));
  if (!isSameOrInsideRoot(realParent, realRoot)) {
    throw new Error(`outputPath must resolve within ${rootLabel} (${realRoot})`);
  }
  const realTarget = join(realParent, basename(resolved));
  if (!isInsideRoot(realTarget, realRoot)) {
    throw new Error(`outputPath must resolve within ${rootLabel} (${realRoot})`);
  }

  return resolved;
}

/** Generate a full diagnostics bundle. */
export async function generateBundle(
  outputPath?: string,
  options: GenerateBundleOptions = {},
): Promise<DoctorBundle> {
  const dataDir = getGuardianDataPath();
  if (!existsSync(dataDir)) {
    await mkdir(dataDir, { recursive: true });
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const zipPath = outputPath !== undefined
    ? await validateBundleOutputPath(outputPath, options)
    : join(dataDir, `bundle-${timestamp}.zip`);

  // Collect system info and single-pass log snapshot
  const claudePath = getClaudeProjectsPath();
  const diskFreeGB = await getDiskFreeGB(homedir());
  const snapshot = options.snapshot ?? await collectLogSnapshot(claudePath);

  // Reuse the single snapshot across preflight scan, biggest files, activity signals, and zip tails
  const claudeProjects = await scanLogs(DEFAULT_CONFIG, snapshot, diskFreeGB);
  const systemInfo = collectSystemInfo(diskFreeGB);

  const sortedFiles = [...snapshot.files].sort((a, b) => b.size - a.size);
  const biggestFiles: Array<{ path: string; sizeMB: number }> = sortedFiles
    .slice(0, 20)
    .map(f => ({ path: f.path, sizeMB: bytesToMB(f.size) }));

  // Read only the trailing journal entries needed for summary/timeline, and stream-count if larger
  const journal = await readJournal(100);
  const journalEntries = journal.length < 100
    ? journal.length
    : await countJsonlEntries(getJournalPath());
  const recentJournal = journal.slice(-50).map(e => ({
    timestamp: e.timestamp,
    action: e.action,
    detail: e.detail,
  }));

  // Collect handle counts for running Claude processes
  const { processes } = await findClaudeProcesses();
  const handleCounts = processes.length > 0
    ? await getHandleCounts(processes.map(p => p.pid))
    : [];

  // Build process snapshot reusing the single-pass log snapshot
  const activity = await checkActivitySignals(processes, null, snapshot);
  const processSnapshot = buildProcessSnapshot(processes, handleCounts, activity);

  // Build timeline from journal + incidents
  const timeline = await buildTimeline(journal, recentJournal);

  const summary: DoctorSummary = {
    timestamp: new Date().toISOString(),
    system: systemInfo,
    claudeProjects,
    biggestFiles,
    journalEntries,
    recentJournal,
    handleCounts,
    processSnapshot,
    timeline,
  };

  // Build the zip (exclusive creation 'wx' prevents symlink/overwrite TOCTOU races)
  await createZipBundle(zipPath, summary, claudePath, sortedFiles);

  return { zipPath, summary };
}

/** Create the actual zip file with summary + log tails. */
async function createZipBundle(
  zipPath: string,
  summary: DoctorSummary,
  claudePath: string,
  sortedFiles: FileWithStats[],
): Promise<void> {
  // Ensure parent dir exists
  const parentDir = dirname(zipPath);
  if (!existsSync(parentDir)) {
    await mkdir(parentDir, { recursive: true });
  }

  // Open exclusively ('wx' => O_WRONLY | O_CREAT | O_EXCL): atomically refuses
  // existing files and symlinks at the target path, closing any TOCTOU window.
  let fh;
  try {
    fh = await open(zipPath, 'wx');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`outputPath already exists and will not be overwritten: ${zipPath}`);
    }
    throw err;
  }

  try {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const output = fh.createWriteStream({ autoClose: true });
      // archiver v8 dropped the callable `archiver('zip', ...)` factory and is
      // ESM-only; the zip format is now its own class.
      const archive = new ZipArchive({ zlib: { level: 9 } });

      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        archive.destroy();
        output.destroy();
        rejectPromise(err);
      };

      output.on('close', () => {
        if (settled) return;
        settled = true;
        resolvePromise();
      });
      output.on('error', fail);
      archive.on('error', fail);
      archive.pipe(output);

      // Add summary.json
      archive.append(JSON.stringify(summary, null, 2), { name: 'summary.json' });

      // Add log tails (async — we queue them as promises)
      const addTails = async () => {
        // Tail the biggest text files from the already-collected snapshot (no extra walk)
        const textFiles = sortedFiles.filter(f =>
          f.path.endsWith('.log') || f.path.endsWith('.jsonl') || f.path.endsWith('.json') || f.path.endsWith('.txt')
        ).slice(0, 20);

        for (const f of textFiles) {
          const tail = await tailFile(f.path, THRESHOLDS.doctorTailLines);
          if (tail.length > 0) {
            const relPath = f.path.replace(claudePath, '').replace(/^[/\\]/, '');
            archive.append(tail, { name: `log-tails/${relPath}` });
          }
        }

        // Stream journal, state, and incidents directly from disk
        const journalPath = getJournalPath();
        if (await pathExists(journalPath)) {
          archive.file(journalPath, { name: 'journal.jsonl' });
        }

        // Add process snapshot
        archive.append(JSON.stringify(summary.processSnapshot, null, 2), { name: 'process.json' });

        // Add timeline
        archive.append(JSON.stringify(summary.timeline, null, 2), { name: 'timeline.json' });

        // Add filtered events (journal entries relevant to recent incidents)
        const events = buildEventLines(summary.recentJournal);
        if (events.length > 0) {
          archive.append(events, { name: 'events.jsonl' });
        }

        // Add current state if available
        const statePath = join(getGuardianDataPath(), 'state.json');
        if (await pathExists(statePath)) {
          archive.file(statePath, { name: 'state.json' });
        }

        // Add incidents log if available
        const incidentsPath = join(getGuardianDataPath(), 'incidents.jsonl');
        if (await pathExists(incidentsPath)) {
          archive.file(incidentsPath, { name: 'incidents.jsonl' });
        }

        await archive.finalize();
      };

      addTails().catch(fail);
    });
  } catch (err) {
    // Clean up partial file created by open(..., 'wx') on failure
    await unlink(zipPath).catch(() => {});
    throw err;
  }
}

/** Build a process snapshot from current processes and handle counts. */
function buildProcessSnapshot(
  processes: ClaudeProcess[],
  handleCounts: HandleCountResult[],
  activity: { logLastModifiedSecondsAgo: number; cpuActive: boolean; sources: string[] },
): ProcessSnapshot {
  const handleMap = new Map(handleCounts.map(h => [h.pid, h.count]));

  return {
    timestamp: new Date().toISOString(),
    processes: processes.map(p => ({
      pid: p.pid,
      name: p.name,
      cpuPercent: p.cpuPercent,
      memoryMB: p.memoryMB,
      uptimeSeconds: p.uptimeSeconds,
      handleCount: handleMap.get(p.pid) ?? null,
    })),
    activitySignals: {
      logLastModifiedSecondsAgo: activity.logLastModifiedSecondsAgo,
      cpuActive: activity.cpuActive,
      sources: activity.sources,
    },
  };
}

/** Build a chronological timeline from journal and incident history. */
async function buildTimeline(
  journal: Array<{ timestamp: string; action: string; detail: string; target?: string }>,
  recentJournal: Array<{ timestamp: string; action: string; detail: string }>,
): Promise<TimelineEvent[]> {
  const events: TimelineEvent[] = [];

  // Add journal events
  for (const entry of journal.slice(-100)) {
    let type: TimelineEvent['type'] = 'journal';
    if (entry.action === 'auto-bundle' || entry.action === 'bundle') {
      type = 'bundle_captured';
    } else if (entry.action.includes('fix') || entry.action.includes('rotate') || entry.action.includes('trim')) {
      type = 'fix_applied';
    }
    events.push({
      timestamp: entry.timestamp,
      type,
      detail: `${entry.action}: ${entry.detail}`,
    });
  }

  // Add incident events
  const incidents = await readIncidentLog(20);
  for (const inc of incidents) {
    events.push({
      timestamp: inc.startedAt,
      type: 'incident_open',
      detail: `Incident ${inc.id} opened (${inc.peakLevel}): ${inc.reason}`,
    });
    if (inc.closedAt) {
      events.push({
        timestamp: inc.closedAt,
        type: 'incident_close',
        detail: `Incident ${inc.id} closed`,
      });
    }
    if (inc.bundleCaptured && inc.bundlePath) {
      events.push({
        timestamp: inc.startedAt, // approximate
        type: 'bundle_captured',
        detail: `Bundle for incident ${inc.id}: ${inc.bundlePath}`,
      });
    }
  }

  // Add current state info
  const state = await readState();
  if (state) {
    events.push({
      timestamp: state.updatedAt,
      type: 'risk_change',
      detail: `Current risk: ${state.hangRisk.level} | attention: ${state.attention.level}`,
    });
    if (state.budgetSummary && state.budgetSummary.currentCap < state.budgetSummary.baseCap) {
      events.push({
        timestamp: state.updatedAt,
        type: 'budget_change',
        detail: `Budget cap: ${state.budgetSummary.currentCap}/${state.budgetSummary.baseCap} (reduced by ${state.budgetSummary.capSetByRisk})`,
      });
    }
  }

  // Sort chronologically
  events.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

  return events;
}

/** Build events.jsonl content from recent journal entries. */
function buildEventLines(recentJournal: Array<{ timestamp: string; action: string; detail: string }>): string {
  return recentJournal.map(e => JSON.stringify(e)).join('\n');
}

/** Format a doctor summary as a human-readable report. */
export function formatDoctorReport(summary: DoctorSummary): string {
  const lines: string[] = [];
  lines.push('=== Claude Guardian Doctor Report ===');
  lines.push(`Generated: ${summary.timestamp}`);
  lines.push('');

  // System
  lines.push('System:');
  lines.push(`  Platform: ${summary.system.platform} ${summary.system.release}`);
  lines.push(`  Arch: ${summary.system.arch}`);
  lines.push(`  Memory: ${summary.system.freeMemoryGB}GB free / ${summary.system.totalMemoryGB}GB total`);
  lines.push(`  CPU: ${summary.system.cpuModel} (${summary.system.cpuCores} cores)`);
  lines.push(`  Disk free: ${Math.round(summary.system.diskFreeGB * 100) / 100}GB`);
  lines.push(`  Node: ${summary.system.nodeVersion}`);
  lines.push('');

  // Claude projects
  lines.push('Claude Projects:');
  lines.push(`  Total size: ${summary.claudeProjects.claudeProjectsSizeMB}MB`);
  lines.push(`  Issues: ${summary.claudeProjects.actions.length}`);
  lines.push('');

  // Biggest files
  if (summary.biggestFiles.length > 0) {
    lines.push('Biggest files:');
    for (const f of summary.biggestFiles.slice(0, 10)) {
      const name = basename(f.path);
      lines.push(`  ${name}: ${f.sizeMB}MB`);
    }
    lines.push('');
  }

  // Process snapshot
  if (summary.processSnapshot.processes.length > 0) {
    lines.push('Process Snapshot:');
    for (const p of summary.processSnapshot.processes) {
      let line = `  PID ${p.pid} (${p.name}): CPU ${p.cpuPercent}% | RAM ${p.memoryMB}MB`;
      if (p.handleCount != null) {
        line += ` | handles=${p.handleCount}`;
      }
      lines.push(line);
    }
    lines.push(`  Activity: log=${summary.processSnapshot.activitySignals.logLastModifiedSecondsAgo}s ago | cpu=${summary.processSnapshot.activitySignals.cpuActive ? 'active' : 'idle'}`);
    lines.push('');
  }

  // Timeline
  if (summary.timeline.length > 0) {
    lines.push(`Timeline: ${summary.timeline.length} events`);
    for (const event of summary.timeline.slice(-10)) {
      lines.push(`  [${event.timestamp}] ${event.type}: ${event.detail}`);
    }
    lines.push('');
  }

  // Journal
  lines.push(`Guardian journal: ${summary.journalEntries} entries`);
  if (summary.recentJournal.length > 0) {
    lines.push('Recent actions:');
    for (const entry of summary.recentJournal.slice(-5)) {
      lines.push(`  [${entry.timestamp}] ${entry.action}: ${entry.detail}`);
    }
  }

  return lines.join('\n');
}
