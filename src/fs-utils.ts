import { stat, statfs, readdir, readFile, writeFile, appendFile, mkdir, rename, open, unlink, type FileHandle } from 'fs/promises';
import { dirname, join } from 'path';
import { randomBytes } from 'crypto';
import { createReadStream, createWriteStream, existsSync } from 'fs';
import { createGzip } from 'zlib';
import { createInterface } from 'readline';
import { pipeline } from 'stream/promises';
import type { JournalEntry } from './types.js';
import { getGuardianDataPath, getJournalPath } from './defaults.js';

/** Default maximum concurrent filesystem operations during directory walks. */
export const DEFAULT_FS_CONCURRENCY = 24;

/** Default chunk size (64KB) for reverse tail reads and line trimming. */
export const TAIL_CHUNK_SIZE = 64 * 1024;

/** Create a lightweight async concurrency limiter with O(1) FIFO dequeue. */
export function createFsLimiter(concurrency: number = DEFAULT_FS_CONCURRENCY): <T>(fn: () => Promise<T>) => Promise<T> {
  const cap = Number.isFinite(concurrency) ? Math.max(1, Math.floor(concurrency)) : DEFAULT_FS_CONCURRENCY;
  let active = 0;
  let head = 0;
  const queue: Array<() => void> = [];

  return async function runLimited<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= cap) {
      await new Promise<void>(resolve => {
        queue.push(resolve);
      });
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      if (head < queue.length) {
        const next = queue[head++];
        if (head > 64 && head * 2 >= queue.length) {
          queue.splice(0, head);
          head = 0;
        }
        next();
      }
    }
  };
}

/** Get size of a file in bytes. Returns 0 if file doesn't exist. */
export async function fileSize(filePath: string): Promise<number> {
  try {
    const s = await stat(filePath);
    return s.size;
  } catch {
    return 0;
  }
}

/** Get total size of a directory (recursive) in bytes with bounded concurrency. */
export async function dirSize(
  dirPath: string,
  concurrency: number = DEFAULT_FS_CONCURRENCY,
): Promise<number> {
  let total = 0;
  const limit = createFsLimiter(concurrency);

  async function walk(currentDir: string): Promise<void> {
    let entries;
    try {
      entries = await limit(() => readdir(currentDir, { withFileTypes: true }));
    } catch {
      return; // dir doesn't exist or unreadable
    }

    const tasks: Promise<void>[] = [];
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        tasks.push(walk(fullPath));
      } else {
        tasks.push(
          limit(() => stat(fullPath))
            .then(s => {
              total += s.size;
            })
            .catch(() => {
              // file disappeared between readdir and stat
            }),
        );
      }
    }
    await Promise.all(tasks);
  }

  await walk(dirPath);
  return total;
}

/** List all files in a directory recursively with bounded concurrency. */
export async function listFilesRecursive(
  dirPath: string,
  concurrency: number = DEFAULT_FS_CONCURRENCY,
): Promise<string[]> {
  const results: string[] = [];
  const limit = createFsLimiter(concurrency);

  async function walk(currentDir: string): Promise<void> {
    let entries;
    try {
      entries = await limit(() => readdir(currentDir, { withFileTypes: true }));
    } catch {
      return; // dir doesn't exist or unreadable
    }

    const tasks: Promise<void>[] = [];
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        tasks.push(walk(fullPath));
      } else {
        results.push(fullPath);
      }
    }
    await Promise.all(tasks);
  }

  await walk(dirPath);
  return results;
}

/** File entry with pre-fetched stats to avoid redundant stat calls. */
export interface FileWithStats {
  path: string;
  size: number;
  mtimeMs: number;
}

/** List all files in a directory recursively with stats (single bounded-concurrency traversal). */
export async function listFilesWithStats(
  dirPath: string,
  concurrency: number = DEFAULT_FS_CONCURRENCY,
): Promise<FileWithStats[]> {
  const results: FileWithStats[] = [];
  const limit = createFsLimiter(concurrency);

  async function walk(currentDir: string): Promise<void> {
    let entries;
    try {
      entries = await limit(() => readdir(currentDir, { withFileTypes: true }));
    } catch {
      return; // dir doesn't exist or unreadable
    }

    const tasks: Promise<void>[] = [];
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        tasks.push(walk(fullPath));
      } else {
        tasks.push(
          limit(() => stat(fullPath))
            .then(s => {
              results.push({ path: fullPath, size: s.size, mtimeMs: s.mtimeMs });
            })
            .catch(() => {
              // file disappeared between readdir and stat
            }),
        );
      }
    }
    await Promise.all(tasks);
  }

  await walk(dirPath);
  return results;
}

/** Get disk free space in GB for the drive containing a given path. */
export async function getDiskFreeGB(targetPath: string): Promise<number> {
  // Normalize Git Bash style Windows paths (/c/Users -> C:/Users) before statfs.
  let normalized = targetPath;
  let drive: string | null = null;
  if (process.platform === 'win32') {
    if (/^\/[a-zA-Z]\//.test(targetPath)) {
      drive = targetPath[1].toUpperCase() + ':';
      normalized = drive + targetPath.substring(2);
    } else if (/^[a-zA-Z]:/.test(targetPath)) {
      drive = targetPath.substring(0, 2).toUpperCase();
    }
  }

  // Primary path: native Node.js fs.promises.statfs (zero subprocess fork).
  if (typeof statfs === 'function') {
    const candidates = drive && normalized !== `${drive}\\` ? [normalized, `${drive}\\`] : [normalized];
    for (const candidate of candidates) {
      try {
        const stats = await statfs(candidate);
        const freeBytes = Number(stats.bavail) * Number(stats.bsize);
        if (Number.isFinite(freeBytes) && freeBytes >= 0) {
          return freeBytes / (1024 ** 3);
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' && candidate !== candidates[candidates.length - 1]) {
          continue;
        }
        break;
      }
    }
  }

  // Fallback path for environments where statfs is unavailable or fails.
  try {
    const { execFile } = await import('child_process');
    const { promisify } = await import('util');
    const execFileAsync = promisify(execFile);

    if (process.platform === 'win32') {
      // UNC paths (\\server\share) and other formats: fall through to return -1
      if (drive) {
        // Try PowerShell first (wmic is deprecated on newer Windows)
        try {
          const { stdout } = await execFileAsync('powershell', [
            '-NoProfile', '-Command',
            `(Get-PSDrive ${drive[0]}).Free`
          ]);
          const freeBytes = parseInt(stdout.trim(), 10);
          if (!isNaN(freeBytes)) {
            return freeBytes / (1024 ** 3);
          }
        } catch {
          // Fall back to wmic
        }

        try {
          const { stdout } = await execFileAsync('wmic', [
            'logicaldisk', 'where', `DeviceID='${drive}'`, 'get', 'FreeSpace', '/value'
          ]);
          const match = stdout.match(/FreeSpace=(\d+)/);
          if (match) {
            return parseInt(match[1], 10) / (1024 ** 3);
          }
        } catch {
          // wmic not available
        }
      }
    } else {
      // Use df on Unix
      const { stdout } = await execFileAsync('df', ['-k', targetPath]);
      const lines = stdout.trim().split('\n');
      if (lines.length >= 2) {
        const parts = lines[1].split(/\s+/);
        const availKB = parseInt(parts[3], 10);
        return availKB / (1024 ** 2);
      }
    }
  } catch {
    // fallback
  }
  return -1; // unknown
}

/** Gzip a file in place (original → original.gz, original deleted). */
export async function gzipFile(filePath: string): Promise<string> {
  const gzPath = filePath + '.gz';
  await pipeline(
    createReadStream(filePath),
    createGzip(),
    createWriteStream(gzPath)
  );
  const { unlink } = await import('fs/promises');
  await unlink(filePath);
  return gzPath;
}

/**
 * Locate the byte offset where the last `keepLines` lines begin, scanning
 * backward from EOF using a single reusable Buffer chunk.
 * Returns 0 if the file has <= `keepLines` lines.
 */
async function findTailStartOffset(
  fh: FileHandle,
  totalSize: number,
  keepLines: number,
  chunkSize: number = TAIL_CHUNK_SIZE,
): Promise<number> {
  if (totalSize === 0) return 0;
  const effectiveChunkSize = Math.max(1, Math.floor(chunkSize));
  const buf = Buffer.allocUnsafe(Math.min(effectiveChunkSize, totalSize));
  let position = totalSize;
  let newlineCount = 0;

  while (position > 0) {
    const readSize = Math.min(effectiveChunkSize, position);
    position -= readSize;
    const { bytesRead } = await fh.read(buf, 0, readSize, position);
    if (bytesRead === 0) break;

    for (let i = bytesRead - 1; i >= 0; i--) {
      if (buf[i] === 0x0a) {
        newlineCount++;
        if (newlineCount === keepLines) {
          return position + i + 1;
        }
      }
    }
  }

  return 0;
}

/**
 * Read the last N lines of a file.
 * Scans backward from EOF in raw Buffer chunks, concatenates once, and decodes
 * UTF-8 once so multi-byte characters spanning chunk boundaries are preserved
 * and repeated string concatenation is eliminated.
 */
export async function tailFile(
  filePath: string,
  lines: number,
  chunkSize: number = TAIL_CHUNK_SIZE,
): Promise<string> {
  if (!Number.isFinite(lines) || lines <= 0) {
    return '';
  }
  const keepLines = Math.floor(lines);
  try {
    const fh = await open(filePath, 'r');
    try {
      const info = await fh.stat();
      if (info.size === 0) return '';

      const effectiveChunkSize = Math.max(1, Math.floor(chunkSize));
      let position = info.size;
      const chunks: Buffer[] = [];
      let newlineCount = 0;

      while (position > 0) {
        const readSize = Math.min(effectiveChunkSize, position);
        position -= readSize;
        const buf = Buffer.allocUnsafe(readSize);
        const { bytesRead } = await fh.read(buf, 0, readSize, position);
        if (bytesRead === 0) break;
        const slice = bytesRead === readSize ? buf : buf.subarray(0, bytesRead);

        let cutIndex = -1;
        for (let i = slice.length - 1; i >= 0; i--) {
          if (slice[i] === 0x0a) {
            newlineCount++;
            if (newlineCount === keepLines) {
              cutIndex = i + 1;
              break;
            }
          }
        }

        if (cutIndex >= 0) {
          if (cutIndex < slice.length) {
            chunks.push(slice.subarray(cutIndex));
          }
          break;
        }
        chunks.push(slice);
      }

      if (chunks.length === 0) return '';
      chunks.reverse();
      return Buffer.concat(chunks).toString('utf-8');
    } finally {
      await fh.close();
    }
  } catch {
    return '';
  }
}

/**
 * Trim a file to its last N lines using constant/bounded memory.
 * Scans backward in raw Buffer chunks to find the exact byte offset, then
 * streams the kept byte range into a sibling temp file and atomically renames.
 * Returns the new size in bytes.
 */
export async function trimFileToLines(
  filePath: string,
  keepLines: number,
  chunkSize: number = TAIL_CHUNK_SIZE,
): Promise<number> {
  if (!Number.isFinite(keepLines) || keepLines <= 0) {
    await writeFile(filePath, '', 'utf-8');
    return 0;
  }
  const keep = Math.floor(keepLines);

  let totalSize: number;
  let startOffset: number;
  const fh = await open(filePath, 'r');
  try {
    const info = await fh.stat();
    totalSize = info.size;
    if (totalSize === 0) return 0;
    startOffset = await findTailStartOffset(fh, totalSize, keep, chunkSize);
  } finally {
    await fh.close();
  }

  if (startOffset === 0) {
    return totalSize;
  }

  const newSize = totalSize - startOffset;
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    if (newSize === 0) {
      await writeFile(tmpPath, '');
    } else {
      await pipeline(
        createReadStream(filePath, { start: startOffset }),
        createWriteStream(tmpPath),
      );
    }
    await rename(tmpPath, filePath);
    return newSize;
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Read entries from an append-only JSONL file.
 * When `lastN` is a positive finite number, scans backward from EOF in raw
 * Buffer chunks and stops as soon as `lastN` valid entries have been parsed.
 * Tolerates blank and corrupt lines without losing surrounding entries.
 */
export async function readJsonlTail<T>(
  filePath: string,
  lastN?: number,
  chunkSize: number = TAIL_CHUNK_SIZE,
): Promise<T[]> {
  const useTail = lastN !== undefined && Number.isFinite(lastN) && lastN > 0;

  if (!useTail) {
    try {
      const entries: T[] = [];
      const rl = createInterface({
        input: createReadStream(filePath, { encoding: 'utf-8' }),
        crlfDelay: Infinity,
      });
      for await (const rawLine of rl) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          entries.push(JSON.parse(line) as T);
        } catch {
          // Skip corrupt line
        }
      }
      return entries;
    } catch {
      return [];
    }
  }

  const keep = Math.floor(lastN);
  try {
    const fh = await open(filePath, 'r');
    try {
      const info = await fh.stat();
      if (info.size === 0) return [];

      const effectiveChunkSize = Math.max(1, Math.floor(chunkSize));
      let position = info.size;
      let remainder = Buffer.alloc(0);
      const validReversed: T[] = [];

      while (position > 0 && validReversed.length < keep) {
        const readSize = Math.min(effectiveChunkSize, position);
        position -= readSize;
        const buf = Buffer.allocUnsafe(readSize);
        const { bytesRead } = await fh.read(buf, 0, readSize, position);
        if (bytesRead === 0) break;
        const chunk = bytesRead === readSize ? buf : buf.subarray(0, bytesRead);
        const combined = remainder.length > 0 ? Buffer.concat([chunk, remainder]) : chunk;

        let parseSlice: Buffer;
        if (position > 0) {
          const firstNl = combined.indexOf(0x0a);
          if (firstNl === -1) {
            remainder = Buffer.from(combined);
            continue;
          }
          remainder = Buffer.from(combined.subarray(0, firstNl));
          parseSlice = combined.subarray(firstNl + 1);
        } else {
          remainder = Buffer.alloc(0);
          parseSlice = combined;
        }

        let end = parseSlice.length;
        while (end > 0 && validReversed.length < keep) {
          const nl = parseSlice.lastIndexOf(0x0a, end - 1);
          const start = nl + 1;
          if (start < end) {
            const line = parseSlice.subarray(start, end).toString('utf-8').trim();
            if (line.length > 0) {
              try {
                validReversed.push(JSON.parse(line) as T);
              } catch {
                // Skip corrupt line — don't lose the rest of the log
              }
            }
          }
          end = nl;
        }
      }

      validReversed.reverse();
      return validReversed;
    } finally {
      await fh.close();
    }
  } catch {
    return [];
  }
}

/** Count valid JSONL entries in a file using streaming I/O (constant memory). */
export async function countJsonlEntries(filePath: string): Promise<number> {
  try {
    let count = 0;
    const rl = createInterface({
      input: createReadStream(filePath, { encoding: 'utf-8' }),
      crlfDelay: Infinity,
    });
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        JSON.parse(line);
        count++;
      } catch {
        // Skip corrupt line
      }
    }
    return count;
  } catch {
    return 0;
  }
}

/** Append a journal entry. */
export async function writeJournalEntry(entry: JournalEntry): Promise<void> {
  const dataDir = getGuardianDataPath();
  if (!existsSync(dataDir)) {
    await mkdir(dataDir, { recursive: true });
  }
  const line = JSON.stringify(entry) + '\n';
  await appendFile(getJournalPath(), line, 'utf-8');
}

/** Read the journal (last N entries). Tolerates corrupt lines. */
export async function readJournal(lastN?: number): Promise<JournalEntry[]> {
  return readJsonlTail<JournalEntry>(getJournalPath(), lastN);
}

/** Bytes to MB, 2 decimal places. */
export function bytesToMB(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 100) / 100;
}

/** Check if a path exists. */
export async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check whether a process with the given PID is currently alive.
 * Uses signal 0: succeeds or throws EPERM when the process exists,
 * and throws ESRCH when no such process exists.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * Atomically write UTF-8 content to `filePath` using a unique sibling temporary
 * filename (`<file>.tmp.<pid>.<rand>`) followed by rename.
 * Retries transient Windows NTFS rename contention (`EPERM`/`EACCES`/`EBUSY`)
 * with bounded backoff, and cleans up the temp file if writing or renaming fails.
 */
export async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true });
  }

  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    await writeFile(tmpPath, content, 'utf-8');
    const maxAttempts = 6;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await rename(tmpPath, filePath);
        return;
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (attempt < maxAttempts && code && TRANSIENT_RENAME_CODES.has(code)) {
          await new Promise((r) => setTimeout(r, 20 * attempt));
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/** Options for cross-process lockfile acquisition. */
export interface FileLockOptions {
  /** Maximum time to wait for the lock in milliseconds (default: 5000). */
  timeoutMs?: number;
  /** Age in milliseconds after which an unowned/stalled lock is treated as stale (default: 30000). */
  staleMs?: number;
  /** Initial retry delay in milliseconds (default: 10). */
  retryMinMs?: number;
  /** Maximum retry delay in milliseconds (default: 100). */
  retryMaxMs?: number;
  /** Override process liveness probe (defaults to `isProcessAlive`). */
  isPidAlive?: (pid: number) => boolean;
}

interface LockPayload {
  pid: number;
  createdAt: number;
  token: string;
}

async function isLockStale(
  lockPath: string,
  staleMs: number,
  checkAlive: (pid: number) => boolean,
): Promise<boolean> {
  try {
    const [raw, info] = await Promise.all([
      readFile(lockPath, 'utf-8'),
      stat(lockPath),
    ]);
    try {
      const parsed = JSON.parse(raw) as Partial<LockPayload>;
      if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        if (!checkAlive(parsed.pid)) {
          return true;
        }
      }
      if (typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt)) {
        return Date.now() - parsed.createdAt >= staleMs;
      }
    } catch {
      // Unparseable lock payload — fall back to mtime age
    }
    return Date.now() - info.mtimeMs >= staleMs;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return false; // Lock was just released
    }
    return false;
  }
}

/**
 * Serialize a read-modify-write critical section across guardian processes using
 * an exclusive (`O_CREAT | O_EXCL` / `wx`) sibling lockfile (`<target>.lock`)
 * with stale-lock recovery and bounded exponential backoff.
 */
export async function withFileLock<T>(
  targetPath: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const staleMs = options.staleMs ?? 30_000;
  const retryMinMs = Math.max(1, options.retryMinMs ?? 10);
  const retryMaxMs = Math.max(retryMinMs, options.retryMaxMs ?? 100);
  const checkAlive = options.isPidAlive ?? isProcessAlive;

  const lockPath = `${targetPath}.lock`;
  const dir = dirname(lockPath);
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true });
  }

  const token = randomBytes(6).toString('hex');
  const payload: LockPayload = {
    pid: process.pid,
    createdAt: Date.now(),
    token,
  };

  const deadline = Date.now() + timeoutMs;
  let delayMs = retryMinMs;

  while (true) {
    try {
      const fh = await open(lockPath, 'wx');
      try {
        await fh.writeFile(JSON.stringify(payload), 'utf-8');
      } finally {
        await fh.close();
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        throw err;
      }

      if (await isLockStale(lockPath, staleMs, checkAlive)) {
        await unlink(lockPath).catch(() => {});
        continue;
      }

      if (Date.now() >= deadline) {
        const timeoutErr = new Error(
          `Timed out waiting for lock ${lockPath} after ${timeoutMs}ms`,
        ) as NodeJS.ErrnoException;
        timeoutErr.code = 'ELOCKTIMEOUT';
        throw timeoutErr;
      }

      const sleepMs = Math.min(delayMs, Math.max(1, deadline - Date.now()));
      await new Promise(resolve => setTimeout(resolve, sleepMs));
      delayMs = Math.min(retryMaxMs, delayMs * 2);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const current = await readFile(lockPath, 'utf-8');
      if (current.includes(token)) {
        await unlink(lockPath);
      }
    } catch {
      // Lockfile already removed
    }
  }
}
