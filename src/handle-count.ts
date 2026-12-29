import { execFile } from 'child_process';
import { promisify } from 'util';
import { readdir } from 'fs/promises';
import { join } from 'path';

const execFileAsync = promisify(execFile);

export interface HandleCountResult {
  pid: number;
  count: number | null;
  error: string | null;
}

function isValidPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0;
}

/** Parse batched Windows PowerShell handle-count JSON output. */
export function parseWindowsHandleCounts(
  stdout: string,
  validPids: number[],
): HandleCountResult[] {
  const byPid = new Map<number, HandleCountResult>();
  const trimmed = stdout.trim();
  if (trimmed) {
    const raw = JSON.parse(trimmed);
    const items = Array.isArray(raw) ? raw : [raw];
    for (const item of items) {
      const pid = Number(item?.pid);
      if (!Number.isInteger(pid)) continue;
      if (typeof item.count === 'number' && Number.isFinite(item.count)) {
        byPid.set(pid, { pid, count: Math.trunc(item.count), error: null });
      } else {
        byPid.set(pid, {
          pid,
          count: null,
          error: typeof item.error === 'string' && item.error ? item.error : 'Unavailable',
        });
      }
    }
  }
  return validPids.map(
    pid => byPid.get(pid) ?? { pid, count: null, error: `No result returned for PID ${pid}` },
  );
}

/** Parse batched macOS `lsof -n -P -p <pids> -F pf` output into per-PID counts. */
export function parseMacOSLsofOutput(
  stdout: string,
  validPids: number[],
): HandleCountResult[] {
  const counts = new Map<number, number>();
  let currentPid: number | null = null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    if (tag === 'p') {
      const parsed = Number.parseInt(rawLine.slice(1), 10);
      currentPid = Number.isInteger(parsed) ? parsed : null;
      if (currentPid !== null && !counts.has(currentPid)) {
        counts.set(currentPid, 0);
      }
    } else if (tag === 'f' && currentPid !== null) {
      counts.set(currentPid, (counts.get(currentPid) ?? 0) + 1);
    }
  }
  return validPids.map(pid => {
    const c = counts.get(pid);
    if (c === undefined) {
      return { pid, count: null, error: `PID ${pid} not found in lsof output` };
    }
    return { pid, count: c, error: null };
  });
}

/** Get open handle/FD count for a single PID. Best-effort, never throws. */
export async function getHandleCount(pid: number): Promise<HandleCountResult> {
  const [result] = await getHandleCounts([pid]);
  return result;
}

/**
 * Get handle counts for multiple PIDs using a single batched OS query on
 * Windows (PowerShell) and macOS (lsof), and native `/proc/<pid>/fd` reads on Linux.
 */
export async function getHandleCounts(pids: number[]): Promise<HandleCountResult[]> {
  if (pids.length === 0) return [];

  const resultsByPid = new Map<number, HandleCountResult>();
  const validPids: number[] = [];
  const seen = new Set<number>();

  for (const pid of pids) {
    if (!isValidPid(pid)) {
      resultsByPid.set(pid, { pid, count: null, error: `Invalid PID: ${pid}` });
    } else if (!seen.has(pid)) {
      seen.add(pid);
      validPids.push(pid);
    }
  }

  if (validPids.length > 0) {
    if (process.platform === 'win32') {
      const batch = await getHandleCountsWindows(validPids);
      for (const r of batch) resultsByPid.set(r.pid, r);
    } else if (process.platform === 'linux') {
      const batch = await Promise.all(validPids.map(pid => getHandleCountLinux(pid)));
      for (const r of batch) resultsByPid.set(r.pid, r);
    } else if (process.platform === 'darwin') {
      const batch = await getHandleCountsMacOS(validPids);
      for (const r of batch) resultsByPid.set(r.pid, r);
    } else {
      for (const pid of validPids) {
        resultsByPid.set(pid, { pid, count: null, error: `Unsupported platform: ${process.platform}` });
      }
    }
  }

  return pids.map(pid => resultsByPid.get(pid) ?? { pid, count: null, error: 'Unavailable' });
}

async function getHandleCountsWindows(validPids: number[]): Promise<HandleCountResult[]> {
  try {
    const pidList = validPids.join(',');
    const script = [
      `@(${pidList}) | ForEach-Object {`,
      `  $id = $_;`,
      `  try {`,
      `    $p = Get-Process -Id $id -ErrorAction Stop;`,
      `    [PSCustomObject]@{ pid = $id; count = [int]$p.HandleCount; error = $null }`,
      `  } catch {`,
      `    [PSCustomObject]@{ pid = $id; count = $null; error = $_.Exception.Message }`,
      `  }`,
      `} | ConvertTo-Json -Compress`,
    ].join(' ');
    const { stdout } = await execFileAsync(
      'powershell',
      ['-NoProfile', '-Command', script],
      { timeout: 5000 },
    );
    return parseWindowsHandleCounts(stdout, validPids);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return validPids.map(pid => ({ pid, count: null, error: msg }));
  }
}

async function getHandleCountLinux(pid: number): Promise<HandleCountResult> {
  try {
    const fdPath = join('/proc', String(pid), 'fd');
    const entries = await readdir(fdPath);
    return { pid, count: entries.length, error: null };
  } catch (err) {
    return { pid, count: null, error: err instanceof Error ? err.message : String(err) };
  }
}

async function getHandleCountsMacOS(validPids: number[]): Promise<HandleCountResult[]> {
  try {
    const { stdout } = await execFileAsync(
      'lsof',
      ['-n', '-P', '-p', validPids.join(','), '-F', 'pf'],
      { timeout: 5000 },
    );
    return parseMacOSLsofOutput(stdout, validPids);
  } catch (err) {
    // lsof exits 1 when some requested PIDs are absent, while still writing
    // valid output for surviving PIDs on stdout.
    const maybeStdout = (err as { stdout?: unknown })?.stdout;
    if (typeof maybeStdout === 'string' && maybeStdout.trim().length > 0) {
      return parseMacOSLsofOutput(maybeStdout, validPids);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return validPids.map(pid => ({ pid, count: null, error: msg }));
  }
}
