import { readdir, stat, mkdir, rm, unlink } from 'fs/promises';
import { join, relative, sep } from 'path';
import { existsSync } from 'fs';
import type { GuardianConfig, PreflightResult, PreflightAction } from './types.js';
import { DEFAULT_CONFIG, THRESHOLDS, getClaudeProjectsPath, getArchivePath } from './defaults.js';
import {
  DEFAULT_FS_CONCURRENCY, createFsLimiter, dirSize, fileSize, getDiskFreeGB,
  gzipFile, trimFileToLines, bytesToMB, pathExists, writeJournalEntry,
  type FileWithStats,
} from './fs-utils.js';

/** Direct child metadata recorded during a single-pass project directory walk. */
export interface ProjectChildEntry {
  name: string;
  path: string;
  isFile: boolean;
  isDirectory: boolean;
  size: number;
  mtimeMs: number;
}

/** Single-pass snapshot of the Claude projects tree. */
export interface LogSnapshot {
  claudePath: string;
  exists: boolean;
  totalBytes: number;
  mostRecentMtimeMs: number;
  files: FileWithStats[];
  /** Aggregate byte size for each top-level project directory. */
  projectDirs: Map<string, number>;
  /** Aggregate byte size for direct subdirectories inside project directories. */
  dirSizes: Map<string, number>;
  /** Direct children recorded for each top-level project directory. */
  projectChildren: Map<string, ProjectChildEntry[]>;
}

/** UUID pattern matching session IDs (directories and files). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Session transcript filename pattern: <uuid>.jsonl or <uuid>.jsonl.gz */
const SESSION_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl(\.gz)?$/i;

/** Entries to never delete inside a project directory. */
const PROTECTED_NAMES = new Set(['memory', 'sessions-index.json']);

/**
 * Collect a single-pass snapshot of Claude's project logs using bounded concurrency.
 * Every directory is read once and every file is stat'd once so callers (status,
 * preflight scan, doctor, watch daemon) can share totals, mtimes, project sizes,
 * and file lists without repeating full recursive walks.
 */
export async function collectLogSnapshot(
  claudePath: string = getClaudeProjectsPath(),
  concurrency: number = DEFAULT_FS_CONCURRENCY,
): Promise<LogSnapshot> {
  const snapshot: LogSnapshot = {
    claudePath,
    exists: false,
    totalBytes: 0,
    mostRecentMtimeMs: 0,
    files: [],
    projectDirs: new Map(),
    dirSizes: new Map(),
    projectChildren: new Map(),
  };

  if (!await pathExists(claudePath)) {
    return snapshot;
  }

  snapshot.exists = true;
  const limit = createFsLimiter(concurrency);

  const recordFile = (
    fullPath: string,
    size: number,
    mtimeMs: number,
    projectDir?: string,
    sessionDir?: string,
  ) => {
    snapshot.files.push({ path: fullPath, size, mtimeMs });
    snapshot.totalBytes += size;
    if (mtimeMs > snapshot.mostRecentMtimeMs) {
      snapshot.mostRecentMtimeMs = mtimeMs;
    }
    if (projectDir) {
      snapshot.projectDirs.set(projectDir, (snapshot.projectDirs.get(projectDir) ?? 0) + size);
    }
    if (sessionDir) {
      snapshot.dirSizes.set(sessionDir, (snapshot.dirSizes.get(sessionDir) ?? 0) + size);
    }
  };

  async function walkNested(currentDir: string, projectDir: string, sessionDir: string): Promise<void> {
    let entries;
    try {
      entries = await limit(() => readdir(currentDir, { withFileTypes: true }));
    } catch {
      return;
    }

    const tasks: Promise<void>[] = [];
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        tasks.push(walkNested(fullPath, projectDir, sessionDir));
      } else {
        tasks.push(
          limit(() => stat(fullPath))
            .then(s => {
              recordFile(fullPath, s.size, s.mtimeMs, projectDir, sessionDir);
            })
            .catch(() => {
              // file disappeared between readdir and stat
            }),
        );
      }
    }
    await Promise.all(tasks);
  }

  async function walkProject(projectDir: string): Promise<void> {
    snapshot.projectDirs.set(projectDir, 0);
    const children: ProjectChildEntry[] = [];
    snapshot.projectChildren.set(projectDir, children);

    let entries;
    try {
      entries = await limit(() => readdir(projectDir, { withFileTypes: true }));
    } catch {
      return;
    }

    const tasks: Promise<void>[] = [];
    for (const entry of entries) {
      const fullPath = join(projectDir, entry.name);
      if (entry.isDirectory()) {
        snapshot.dirSizes.set(fullPath, 0);
        if (!PROTECTED_NAMES.has(entry.name) && UUID_RE.test(entry.name)) {
          tasks.push(
            limit(() => stat(fullPath))
              .then(s => {
                children.push({
                  name: entry.name,
                  path: fullPath,
                  isFile: false,
                  isDirectory: true,
                  size: 0,
                  mtimeMs: s.mtimeMs,
                });
              })
              .catch(() => {
                // dir disappeared
              }),
          );
        }
        tasks.push(walkNested(fullPath, projectDir, fullPath));
      } else {
        const isFile = entry.isFile();
        tasks.push(
          limit(() => stat(fullPath))
            .then(s => {
              recordFile(fullPath, s.size, s.mtimeMs, projectDir);
              children.push({
                name: entry.name,
                path: fullPath,
                isFile,
                isDirectory: false,
                size: s.size,
                mtimeMs: s.mtimeMs,
              });
            })
            .catch(() => {
              // file disappeared between readdir and stat
            }),
        );
      }
    }
    await Promise.all(tasks);
  }

  let topEntries;
  try {
    topEntries = await limit(() => readdir(claudePath, { withFileTypes: true }));
  } catch {
    return snapshot;
  }

  const tasks: Promise<void>[] = [];
  for (const entry of topEntries) {
    const fullPath = join(claudePath, entry.name);
    if (entry.isDirectory()) {
      tasks.push(walkProject(fullPath));
    } else {
      tasks.push(
        limit(() => stat(fullPath))
          .then(s => {
            recordFile(fullPath, s.size, s.mtimeMs);
          })
          .catch(() => {
            // file disappeared
          }),
      );
    }
  }
  await Promise.all(tasks);

  return snapshot;
}

/** Scan Claude's project logs and return a preflight report (single-pass). */
export async function scanLogs(
  config: GuardianConfig = DEFAULT_CONFIG,
  preScanned?: LogSnapshot,
  preFetchedDiskFreeGB?: number,
): Promise<PreflightResult> {
  const claudePath = preScanned?.claudePath ?? getClaudeProjectsPath();
  const diskFreeGB = preFetchedDiskFreeGB !== undefined
    ? preFetchedDiskFreeGB
    : await getDiskFreeGB(claudePath);
  const diskFreeWarning = diskFreeGB >= 0 && diskFreeGB < THRESHOLDS.diskFreeWarningGB;

  const result: PreflightResult = {
    diskFreeGB: Math.round(diskFreeGB * 100) / 100,
    diskFreeWarning,
    claudeProjectsPath: null,
    claudeProjectsSizeMB: 0,
    entries: [],
    actions: [],
  };

  const snapshot = preScanned ?? await collectLogSnapshot(claudePath);
  if (!snapshot.exists) {
    return result;
  }

  result.claudeProjectsPath = snapshot.claudePath;
  result.claudeProjectsSizeMB = bytesToMB(snapshot.totalBytes);

  // Top-level project directories from the single-pass snapshot
  for (const [fullPath, size] of snapshot.projectDirs) {
    result.entries.push({
      path: fullPath,
      sizeBytes: size,
      sizeMB: bytesToMB(size),
      isFile: false,
    });
  }

  // Sort by size descending
  result.entries.sort((a, b) => b.sizeBytes - a.sizeBytes);

  // Flag oversized directories
  for (const entry of result.entries) {
    if (entry.sizeMB > config.maxProjectLogDirMB) {
      result.actions.push({
        type: 'warning',
        target: entry.path,
        detail: `Project log dir is ${entry.sizeMB}MB (limit: ${config.maxProjectLogDirMB}MB)`,
      });
    }
  }

  // Count stale sessions per project directory from snapshot data
  const cutoff = Date.now() - THRESHOLDS.staleSessionDays * 24 * 60 * 60 * 1000;
  for (const entry of result.entries) {
    if (entry.isFile) continue;
    const subEntries = snapshot.projectChildren.get(entry.path) ?? [];
    let staleCount = 0;
    let staleBytes = 0;
    for (const sub of subEntries) {
      if (PROTECTED_NAMES.has(sub.name)) continue;
      const isSessionFile = sub.isFile && SESSION_FILE_RE.test(sub.name);
      const isSessionDir = sub.isDirectory && UUID_RE.test(sub.name);
      if (!isSessionFile && !isSessionDir) continue;
      if (sub.mtimeMs < cutoff) {
        staleCount++;
        staleBytes += sub.isFile ? sub.size : (snapshot.dirSizes.get(sub.path) ?? 0);
      }
    }
    if (staleCount > 0) {
      result.actions.push({
        type: 'warning',
        target: entry.path,
        detail: `${staleCount} stale session(s) (${bytesToMB(staleBytes)}MB) older than ${THRESHOLDS.staleSessionDays}d. Run with --fix to clean.`,
      });
    }
  }

  // Flag individual oversized files from the single-pass snapshot
  for (const file of snapshot.files) {
    const sizeMB = bytesToMB(file.size);
    if (sizeMB > THRESHOLDS.maxFileMB && !file.path.endsWith('.gz')) {
      result.actions.push({
        type: 'warning',
        target: file.path,
        detail: `File is ${sizeMB}MB (limit: ${THRESHOLDS.maxFileMB}MB)`,
      });
    }
  }

  if (diskFreeWarning) {
    result.actions.push({
      type: 'warning',
      target: 'disk',
      detail: `Disk free space is ${result.diskFreeGB}GB (threshold: ${THRESHOLDS.diskFreeWarningGB}GB)`,
    });
  }

  return result;
}

/** Fix issues found in preflight — rotate, trim, and compress. */
export async function fixLogs(
  config: GuardianConfig = DEFAULT_CONFIG,
  aggressive: boolean = false,
  preScanned?: LogSnapshot,
  preFetchedDiskFreeGB?: number,
): Promise<PreflightAction[]> {
  const claudePath = preScanned?.claudePath ?? getClaudeProjectsPath();
  const actions: PreflightAction[] = [];

  const diskFreeGB = preFetchedDiskFreeGB !== undefined
    ? preFetchedDiskFreeGB
    : await getDiskFreeGB(claudePath);
  const effectiveAggressive = aggressive || (diskFreeGB >= 0 && diskFreeGB < THRESHOLDS.diskFreeWarningGB);

  // Single traversal: reuse caller's pre-collected snapshot when available (af37f477)
  const snapshot = preScanned ?? await collectLogSnapshot(claudePath);
  if (!snapshot.exists) {
    return actions;
  }

  const now = Date.now();
  const deltaByProject = new Map<string, number>();

  const getProjectDirForFile = (filePath: string): string | undefined => {
    const rel = relative(claudePath, filePath);
    const sepIdx = rel.indexOf(sep);
    if (sepIdx <= 0) return undefined;
    return join(claudePath, rel.slice(0, sepIdx));
  };

  for (const file of snapshot.files) {
    // Skip already compressed files
    if (file.path.endsWith('.gz')) continue;

    const size = file.size;
    const sizeMB = bytesToMB(size);

    // Check file age
    const ageDays = (now - file.mtimeMs) / (1000 * 60 * 60 * 24);
    const retainDays = effectiveAggressive ? Math.floor(THRESHOLDS.retainDays / 2) : THRESHOLDS.retainDays;

    // Rotate old files (gzip them)
    if (ageDays > retainDays && sizeMB > 1) {
      try {
        const gzPath = await gzipFile(file.path);
        const newSize = await fileSize(gzPath);
        const action: PreflightAction = {
          type: 'rotated',
          target: file.path,
          detail: `Compressed ${sizeMB}MB → ${bytesToMB(newSize)}MB (${Math.round(ageDays)}d old)`,
          sizeBefore: size,
          sizeAfter: newSize,
        };
        actions.push(action);
        const proj = getProjectDirForFile(file.path);
        if (proj) deltaByProject.set(proj, (deltaByProject.get(proj) ?? 0) + (size - newSize));
        await writeJournalEntry({
          timestamp: new Date().toISOString(),
          action: 'rotated',
          target: file.path,
          detail: action.detail,
          sizeBefore: size,
          sizeAfter: newSize,
        });
      } catch {
        // Skip files we can't compress
      }
      continue;
    }

    // Trim oversized files (keep last N lines)
    if (sizeMB > THRESHOLDS.maxFileMB || (effectiveAggressive && sizeMB > THRESHOLDS.maxFileMB / 2)) {
      // Only trim text-ish files
      if (isTextFile(file.path)) {
        try {
          const keepLines = effectiveAggressive ? 5000 : 10000;
          const newSize = await trimFileToLines(file.path, keepLines);
          const action: PreflightAction = {
            type: 'trimmed',
            target: file.path,
            detail: `Trimmed ${sizeMB}MB → ${bytesToMB(newSize)}MB (kept last ${keepLines} lines)`,
            sizeBefore: size,
            sizeAfter: newSize,
          };
          actions.push(action);
          const proj = getProjectDirForFile(file.path);
          if (proj) deltaByProject.set(proj, (deltaByProject.get(proj) ?? 0) + (size - newSize));
          await writeJournalEntry({
            timestamp: new Date().toISOString(),
            action: 'trimmed',
            target: file.path,
            detail: action.detail,
            sizeBefore: size,
            sizeAfter: newSize,
          });
        } catch {
          // Skip files we can't trim
        }
      }
    }
  }

  // Clean stale session transcripts from each project directory (reusing snapshot metadata)
  for (const projectDir of snapshot.projectDirs.keys()) {
    const sessionActions = await cleanStaleSessions(projectDir, effectiveAggressive, snapshot);
    for (const sa of sessionActions) {
      actions.push(sa);
      if (sa.sizeBefore !== undefined && sa.sizeAfter !== undefined) {
        deltaByProject.set(
          projectDir,
          (deltaByProject.get(projectDir) ?? 0) + (sa.sizeBefore - sa.sizeAfter),
        );
      }
    }
  }

  // Check total project dir sizes after per-file fixes using tracked deltas (no extra walk)
  for (const [projectDir, initialSize] of snapshot.projectDirs) {
    const size = Math.max(0, initialSize - (deltaByProject.get(projectDir) ?? 0));
    const sizeMB = bytesToMB(size);

    if (sizeMB > config.maxProjectLogDirMB) {
      const archiveDir = getArchivePath();
      if (!existsSync(archiveDir)) {
        await mkdir(archiveDir, { recursive: true });
      }

      const action: PreflightAction = {
        type: 'warning',
        target: projectDir,
        detail: `Directory still ${sizeMB}MB after trimming (limit: ${config.maxProjectLogDirMB}MB). Manual review recommended.`,
      };
      actions.push(action);
    }
  }

  return actions;
}

/** Format a preflight result as a human-readable report. */
export function formatPreflightReport(result: PreflightResult): string {
  const lines: string[] = [];
  lines.push('=== Claude Guardian Preflight ===');
  lines.push('');

  // Disk
  if (result.diskFreeGB >= 0) {
    const icon = result.diskFreeWarning ? 'WARNING' : 'OK';
    lines.push(`Disk free: ${result.diskFreeGB}GB [${icon}]`);
  } else {
    lines.push('Disk free: unknown');
  }

  // Claude projects
  if (result.claudeProjectsPath) {
    lines.push(`Claude projects: ${result.claudeProjectsPath}`);
    lines.push(`Total size: ${result.claudeProjectsSizeMB}MB`);
    lines.push('');

    if (result.entries.length > 0) {
      lines.push('Project directories (by size):');
      for (const entry of result.entries.slice(0, 10)) {
        const name = entry.path.split(/[/\\]/).pop() || entry.path;
        lines.push(`  ${name}: ${entry.sizeMB}MB`);
      }
      if (result.entries.length > 10) {
        lines.push(`  ... and ${result.entries.length - 10} more`);
      }
    }
  } else {
    lines.push('Claude projects: not found (no ~/.claude/projects)');
  }

  // Actions/warnings
  if (result.actions.length > 0) {
    lines.push('');
    lines.push('Issues found:');
    for (const action of result.actions) {
      lines.push(`  [${action.type.toUpperCase()}] ${action.detail}`);
    }
  } else {
    lines.push('');
    lines.push('No issues found.');
  }

  return lines.join('\n');
}

/** Format fix actions as a human-readable report. */
export function formatFixReport(actions: PreflightAction[]): string {
  if (actions.length === 0) {
    return 'No actions needed — logs look healthy.';
  }

  const lines: string[] = [];
  lines.push('=== Claude Guardian Fix Report ===');
  lines.push('');

  let totalSaved = 0;
  for (const action of actions) {
    lines.push(`[${action.type.toUpperCase()}] ${action.detail}`);
    if (action.sizeBefore !== undefined && action.sizeAfter !== undefined) {
      totalSaved += action.sizeBefore - action.sizeAfter;
    }
  }

  if (totalSaved > 0) {
    lines.push('');
    lines.push(`Total space recovered: ${bytesToMB(totalSaved)}MB`);
  }

  return lines.join('\n');
}

/** Generate a one-line health banner. */
export function healthBanner(result: PreflightResult): string {
  const parts: string[] = [];
  parts.push(`disk=${result.diskFreeGB}GB`);
  parts.push(`logs=${result.claudeProjectsSizeMB}MB`);
  parts.push(`issues=${result.actions.length}`);
  if (result.diskFreeWarning) parts.push('LOW-DISK');
  return `[guardian] ${parts.join(' | ')}`;
}

/**
 * Clean stale session transcripts from a single project directory.
 * Removes UUID-named .jsonl files, .jsonl.gz files, and UUID-named
 * subdirectories older than the configured threshold.
 * Reuses pre-collected LogSnapshot children and dirSizes when supplied (af37f477).
 */
export async function cleanStaleSessions(
  projectDir: string,
  aggressive: boolean = false,
  preScanned?: LogSnapshot,
): Promise<PreflightAction[]> {
  const actions: PreflightAction[] = [];
  const retainDays = aggressive
    ? Math.floor(THRESHOLDS.staleSessionDays / 2)
    : THRESHOLDS.staleSessionDays;
  const cutoff = Date.now() - retainDays * 24 * 60 * 60 * 1000;

  const cachedChildren = preScanned?.projectChildren.get(projectDir);
  if (cachedChildren !== undefined) {
    for (const child of cachedChildren) {
      const name = child.name;
      if (PROTECTED_NAMES.has(name)) continue;

      if (child.isFile) {
        const match = name.match(/^([0-9a-f-]+)\.jsonl(\.gz)?$/i);
        if (!match || !UUID_RE.test(match[1])) continue;
        if (child.mtimeMs < cutoff) {
          try {
            await unlink(child.path);
            const size = child.size;
            const action: PreflightAction = {
              type: 'cleaned',
              target: child.path,
              detail: `Removed stale session transcript ${name} (${bytesToMB(size)}MB, ${Math.round((Date.now() - child.mtimeMs) / 86400000)}d old)`,
              sizeBefore: size,
              sizeAfter: 0,
            };
            actions.push(action);
            await writeJournalEntry({
              timestamp: new Date().toISOString(),
              action: 'cleaned',
              target: child.path,
              detail: action.detail,
              sizeBefore: size,
              sizeAfter: 0,
            });
          } catch {
            // Skip files we can't delete (e.g. already compressed/moved earlier in fixLogs)
          }
        }
      } else if (child.isDirectory) {
        if (!UUID_RE.test(name)) continue;
        if (child.mtimeMs < cutoff) {
          try {
            const size = preScanned?.dirSizes.get(child.path) ?? await dirSize(child.path);
            await rm(child.path, { recursive: true, force: true });
            const action: PreflightAction = {
              type: 'cleaned',
              target: child.path,
              detail: `Removed stale session dir ${name} (${bytesToMB(size)}MB, ${Math.round((Date.now() - child.mtimeMs) / 86400000)}d old)`,
              sizeBefore: size,
              sizeAfter: 0,
            };
            actions.push(action);
            await writeJournalEntry({
              timestamp: new Date().toISOString(),
              action: 'cleaned',
              target: child.path,
              detail: action.detail,
              sizeBefore: size,
              sizeAfter: 0,
            });
          } catch {
            // Skip dirs we can't delete
          }
        }
      }
    }
    return actions;
  }

  let entries;
  try {
    entries = await readdir(projectDir, { withFileTypes: true });
  } catch {
    return actions;
  }

  for (const entry of entries) {
    const name = entry.name;

    // Never touch protected entries
    if (PROTECTED_NAMES.has(name)) continue;

    const fullPath = join(projectDir, name);

    if (entry.isFile()) {
      // Match: <uuid>.jsonl or <uuid>.jsonl.gz
      const match = name.match(/^([0-9a-f-]+)\.jsonl(\.gz)?$/i);
      if (!match) continue;
      const stem = match[1];
      if (!UUID_RE.test(stem)) continue;

      try {
        const fileStat = await stat(fullPath);
        if (fileStat.mtimeMs < cutoff) {
          const size = fileStat.size;
          await unlink(fullPath);
          const action: PreflightAction = {
            type: 'cleaned',
            target: fullPath,
            detail: `Removed stale session transcript ${name} (${bytesToMB(size)}MB, ${Math.round((Date.now() - fileStat.mtimeMs) / 86400000)}d old)`,
            sizeBefore: size,
            sizeAfter: 0,
          };
          actions.push(action);
          await writeJournalEntry({
            timestamp: new Date().toISOString(),
            action: 'cleaned',
            target: fullPath,
            detail: action.detail,
            sizeBefore: size,
            sizeAfter: 0,
          });
        }
      } catch {
        // Skip files we can't stat or delete
      }
    } else if (entry.isDirectory()) {
      // Match UUID-named session directories
      if (!UUID_RE.test(name)) continue;

      try {
        const dirStat = await stat(fullPath);
        if (dirStat.mtimeMs < cutoff) {
          const size = await dirSize(fullPath);
          await rm(fullPath, { recursive: true, force: true });
          const action: PreflightAction = {
            type: 'cleaned',
            target: fullPath,
            detail: `Removed stale session dir ${name} (${bytesToMB(size)}MB, ${Math.round((Date.now() - dirStat.mtimeMs) / 86400000)}d old)`,
            sizeBefore: size,
            sizeAfter: 0,
          };
          actions.push(action);
          await writeJournalEntry({
            timestamp: new Date().toISOString(),
            action: 'cleaned',
            target: fullPath,
            detail: action.detail,
            sizeBefore: size,
            sizeAfter: 0,
          });
        }
      } catch {
        // Skip dirs we can't remove
      }
    }
  }

  return actions;
}

/** Lightweight summary returned by incremental watch-daemon log polling. */
export interface LogActivitySummary {
  claudePath: string;
  exists: boolean;
  totalBytes: number;
  mostRecentMtimeMs: number;
  /** True when this poll performed a full tree scan rather than an incremental refresh. */
  fullScan: boolean;
  /** Number of filesystem stat calls performed during this poll (diagnostics/tests). */
  statCount: number;
}

export interface LogActivityTrackerOptions {
  /** How often to run a full tree reconcile even if directory mtimes did not change (default: 60s). */
  fullScanIntervalMs?: number;
  /** Files modified within this window are tracked as active and re-stat'd on fast polls (default: 10m). */
  activeWindowMs?: number;
  /** Bounded filesystem concurrency for full/project rescans. */
  concurrency?: number;
}

interface TrackedFile {
  size: number;
  mtimeMs: number;
  projectDir: string | null;
}

/**
 * Incremental log activity tracker for steady-state watch daemon polling.
 *
 * Avoids traversing all historical log files and building full file/session maps
 * every 2 seconds:
 * - Full scans run on cold start, when the root projects directory mtime changes,
 *   after `invalidate()`, or every `fullScanIntervalMs` (default 60s) as a reconcile.
 * - Between full scans, polls only re-stat recently active files and check top-level
 *   project directory mtimes, rescanning an individual project dir only if its mtime changed.
 */
export class LogActivityTracker {
  private readonly fullScanIntervalMs: number;
  private readonly activeWindowMs: number;
  private readonly concurrency: number;

  private trackedPath: string | null = null;
  private lastFullScanMs = 0;
  private rootMtimeMs = 0;
  private totalBytes = 0;
  private mostRecentMtimeMs = 0;
  private projectDirMtimes = new Map<string, number>();
  private projectDirBytes = new Map<string, number>();
  private activeFiles = new Map<string, TrackedFile>();

  constructor(opts: LogActivityTrackerOptions = {}) {
    this.fullScanIntervalMs = opts.fullScanIntervalMs ?? 60_000;
    this.activeWindowMs = opts.activeWindowMs ?? 10 * 60_000;
    this.concurrency = opts.concurrency ?? DEFAULT_FS_CONCURRENCY;
  }

  /** Force the next poll to run a full scan (e.g. after auto-fix). */
  invalidate(): void {
    this.lastFullScanMs = 0;
  }

  /** Reset all cached state (e.g. when directory disappears or path changes). */
  private reset(): void {
    this.lastFullScanMs = 0;
    this.rootMtimeMs = 0;
    this.totalBytes = 0;
    this.mostRecentMtimeMs = 0;
    this.projectDirMtimes.clear();
    this.projectDirBytes.clear();
    this.activeFiles.clear();
  }

  /** Poll log totals and latest modification time with minimal I/O. */
  async poll(
    claudePath: string = getClaudeProjectsPath(),
    nowMs: number = Date.now(),
  ): Promise<LogActivitySummary> {
    if (this.trackedPath !== claudePath) {
      this.trackedPath = claudePath;
      this.reset();
    }

    let statCount = 0;
    let rootStat;
    try {
      statCount++;
      rootStat = await stat(claudePath);
    } catch {
      this.reset();
      return {
        claudePath,
        exists: false,
        totalBytes: 0,
        mostRecentMtimeMs: 0,
        fullScan: false,
        statCount,
      };
    }

    const needsFullScan =
      this.lastFullScanMs === 0 ||
      nowMs - this.lastFullScanMs >= this.fullScanIntervalMs ||
      rootStat.mtimeMs !== this.rootMtimeMs;

    if (needsFullScan) {
      const scanStats = await this.runFullScan(claudePath, rootStat.mtimeMs, nowMs);
      return {
        claudePath,
        exists: true,
        totalBytes: this.totalBytes,
        mostRecentMtimeMs: this.mostRecentMtimeMs,
        fullScan: true,
        statCount: statCount + scanStats,
      };
    }

    const incStats = await this.runIncrementalPoll(nowMs);
    return {
      claudePath,
      exists: true,
      totalBytes: Math.max(0, this.totalBytes),
      mostRecentMtimeMs: this.mostRecentMtimeMs,
      fullScan: false,
      statCount: statCount + incStats,
    };
  }

  private async runFullScan(
    claudePath: string,
    rootMtimeMs: number,
    nowMs: number,
  ): Promise<number> {
    const limit = createFsLimiter(this.concurrency);
    const activeCutoff = nowMs - this.activeWindowMs;

    let totalBytes = 0;
    let mostRecentMtimeMs = 0;
    let statCount = 0;
    const projectDirMtimes = new Map<string, number>();
    const projectDirBytes = new Map<string, number>();
    const activeFiles = new Map<string, TrackedFile>();

    const walkDir = async (dir: string, projectDir: string | null): Promise<number> => {
      let entries;
      try {
        entries = await limit(() => readdir(dir, { withFileTypes: true }));
      } catch {
        return 0;
      }

      let dirBytes = 0;
      const tasks: Promise<void>[] = [];
      for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          tasks.push(
            walkDir(fullPath, projectDir).then(subBytes => {
              dirBytes += subBytes;
            }),
          );
        } else {
          tasks.push(
            limit(() => {
              statCount++;
              return stat(fullPath);
            })
              .then(s => {
                dirBytes += s.size;
                totalBytes += s.size;
                if (s.mtimeMs > mostRecentMtimeMs) {
                  mostRecentMtimeMs = s.mtimeMs;
                }
                if (s.mtimeMs >= activeCutoff) {
                  activeFiles.set(fullPath, { size: s.size, mtimeMs: s.mtimeMs, projectDir });
                }
              })
              .catch(() => {
                // file disappeared between readdir and stat
              }),
          );
        }
      }
      await Promise.all(tasks);
      return dirBytes;
    };

    let topEntries;
    try {
      topEntries = await limit(() => readdir(claudePath, { withFileTypes: true }));
    } catch {
      this.reset();
      return statCount;
    }

    const tasks: Promise<void>[] = [];
    for (const entry of topEntries) {
      const fullPath = join(claudePath, entry.name);
      if (entry.isDirectory()) {
        tasks.push(
          limit(() => {
            statCount++;
            return stat(fullPath);
          })
            .then(async s => {
              projectDirMtimes.set(fullPath, s.mtimeMs);
              const bytes = await walkDir(fullPath, fullPath);
              projectDirBytes.set(fullPath, bytes);
            })
            .catch(() => {
              // dir disappeared
            }),
        );
      } else {
        tasks.push(
          limit(() => {
            statCount++;
            return stat(fullPath);
          })
            .then(s => {
              totalBytes += s.size;
              if (s.mtimeMs > mostRecentMtimeMs) {
                mostRecentMtimeMs = s.mtimeMs;
              }
              if (s.mtimeMs >= activeCutoff) {
                activeFiles.set(fullPath, { size: s.size, mtimeMs: s.mtimeMs, projectDir: null });
              }
            })
            .catch(() => {
              // file disappeared
            }),
        );
      }
    }
    await Promise.all(tasks);

    this.rootMtimeMs = rootMtimeMs;
    this.lastFullScanMs = nowMs;
    this.totalBytes = totalBytes;
    this.mostRecentMtimeMs = mostRecentMtimeMs;
    this.projectDirMtimes = projectDirMtimes;
    this.projectDirBytes = projectDirBytes;
    this.activeFiles = activeFiles;

    return statCount;
  }

  private async runIncrementalPoll(nowMs: number): Promise<number> {
    const limit = createFsLimiter(this.concurrency);
    const activeCutoff = nowMs - this.activeWindowMs;
    let statCount = 0;

    // 1. Check tracked top-level project dir mtimes; rescan only dirs whose mtime changed
    const changedProjects: Array<{ dir: string; newMtimeMs: number }> = [];
    const removedProjects: string[] = [];

    const dirChecks: Promise<void>[] = [];
    for (const [projDir, prevMtime] of this.projectDirMtimes) {
      dirChecks.push(
        limit(() => {
          statCount++;
          return stat(projDir);
        })
          .then(s => {
            if (s.mtimeMs !== prevMtime) {
              changedProjects.push({ dir: projDir, newMtimeMs: s.mtimeMs });
            }
          })
          .catch(() => {
            removedProjects.push(projDir);
          }),
      );
    }
    await Promise.all(dirChecks);

    for (const removedDir of removedProjects) {
      const prevBytes = this.projectDirBytes.get(removedDir) ?? 0;
      this.totalBytes = Math.max(0, this.totalBytes - prevBytes);
      this.projectDirMtimes.delete(removedDir);
      this.projectDirBytes.delete(removedDir);
      for (const [filePath, info] of this.activeFiles) {
        if (info.projectDir === removedDir) {
          this.activeFiles.delete(filePath);
        }
      }
    }

    const rescannedProjects = new Set<string>();
    for (const { dir: projDir, newMtimeMs } of changedProjects) {
      rescannedProjects.add(projDir);
      const prevBytes = this.projectDirBytes.get(projDir) ?? 0;
      for (const [filePath, info] of this.activeFiles) {
        if (info.projectDir === projDir) {
          this.activeFiles.delete(filePath);
        }
      }

      let newProjectBytes = 0;
      const walkProject = async (currentDir: string): Promise<void> => {
        let entries;
        try {
          entries = await limit(() => readdir(currentDir, { withFileTypes: true }));
        } catch {
          return;
        }
        const tasks: Promise<void>[] = [];
        for (const entry of entries) {
          const fullPath = join(currentDir, entry.name);
          if (entry.isDirectory()) {
            tasks.push(walkProject(fullPath));
          } else {
            tasks.push(
              limit(() => {
                statCount++;
                return stat(fullPath);
              })
                .then(s => {
                  newProjectBytes += s.size;
                  if (s.mtimeMs > this.mostRecentMtimeMs) {
                    this.mostRecentMtimeMs = s.mtimeMs;
                  }
                  if (s.mtimeMs >= activeCutoff) {
                    this.activeFiles.set(fullPath, { size: s.size, mtimeMs: s.mtimeMs, projectDir: projDir });
                  }
                })
                .catch(() => {
                  // file disappeared
                }),
            );
          }
        }
        await Promise.all(tasks);
      };

      await walkProject(projDir);
      this.totalBytes = Math.max(0, this.totalBytes - prevBytes + newProjectBytes);
      this.projectDirBytes.set(projDir, newProjectBytes);
      this.projectDirMtimes.set(projDir, newMtimeMs);
    }

    // 2. Re-stat active files not already covered by a project rescan
    const fileChecks: Promise<void>[] = [];
    for (const [filePath, info] of Array.from(this.activeFiles.entries())) {
      if (info.projectDir && rescannedProjects.has(info.projectDir)) continue;
      fileChecks.push(
        limit(() => {
          statCount++;
          return stat(filePath);
        })
          .then(s => {
            const delta = s.size - info.size;
            if (delta !== 0) {
              this.totalBytes = Math.max(0, this.totalBytes + delta);
              if (info.projectDir) {
                this.projectDirBytes.set(
                  info.projectDir,
                  Math.max(0, (this.projectDirBytes.get(info.projectDir) ?? 0) + delta),
                );
              }
            }
            if (s.mtimeMs > this.mostRecentMtimeMs) {
              this.mostRecentMtimeMs = s.mtimeMs;
            }
            if (s.mtimeMs < activeCutoff) {
              this.activeFiles.delete(filePath);
            } else {
              this.activeFiles.set(filePath, {
                size: s.size,
                mtimeMs: s.mtimeMs,
                projectDir: info.projectDir,
              });
            }
          })
          .catch(() => {
            this.totalBytes = Math.max(0, this.totalBytes - info.size);
            if (info.projectDir) {
              this.projectDirBytes.set(
                info.projectDir,
                Math.max(0, (this.projectDirBytes.get(info.projectDir) ?? 0) - info.size),
              );
            }
            this.activeFiles.delete(filePath);
          }),
      );
    }
    await Promise.all(fileChecks);

    return statCount;
  }
}

/** Check if a file is likely text-based (safe to trim by lines). */
function isTextFile(filePath: string): boolean {
  const textExtensions = [
    '.log', '.jsonl', '.json', '.txt', '.md',
    '.yaml', '.yml', '.toml', '.csv', '.ndjson',
  ];
  const lower = filePath.toLowerCase();
  return textExtensions.some(ext => lower.endsWith(ext));
}
