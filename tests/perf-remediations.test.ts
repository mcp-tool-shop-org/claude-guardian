import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, utimes, stat } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';

const execFileSpyState = vi.hoisted(() => ({ count: 0 }));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFile: vi.fn((...args: Parameters<typeof actual.execFile>) => {
      execFileSpyState.count++;
      return actual.execFile(...args);
    }),
  };
});
import {
  createFsLimiter,
  dirSize,
  getDiskFreeGB,
  listFilesRecursive,
  listFilesWithStats,
  tailFile,
  trimFileToLines,
  readJsonlTail,
  countJsonlEntries,
  readJournal,
  writeJournalEntry,
} from '../src/fs-utils.js';
import { collectLogSnapshot, scanLogs, fixLogs, cleanStaleSessions, LogActivityTracker } from '../src/log-manager.js';
import { checkActivitySignals } from '../src/process-monitor.js';
import { IncidentTracker, readIncidentLog } from '../src/incident.js';
import { DEFAULT_CONFIG, getGuardianDataPath } from '../src/defaults.js';

describe('perf remediations', () => {
  let tempDir: string;
  let origHome: string | undefined;
  let origUserProfile: string | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'guardian-perf-'));
    origHome = process.env.HOME;
    origUserProfile = process.env.USERPROFILE;
  });

  afterEach(async () => {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
    await rm(tempDir, { recursive: true, force: true });
  });

  describe('bounded-concurrency fs traversal', () => {
    it('enforces the configured concurrency cap', async () => {
      const limit = createFsLimiter(4);
      let active = 0;
      let maxActive = 0;

      await Promise.all(
        Array.from({ length: 24 }, () =>
          limit(async () => {
            active++;
            if (active > maxActive) maxActive = active;
            await new Promise(resolve => setTimeout(resolve, 10));
            active--;
          }),
        ),
      );

      expect(maxActive).toBeLessThanOrEqual(4);
      expect(maxActive).toBeGreaterThan(1);
    });

    it('dirSize, listFilesRecursive, and listFilesWithStats match across nested trees', async () => {
      let expectedBytes = 0;
      const expectedPaths = new Set<string>();

      for (let p = 0; p < 5; p++) {
        const proj = join(tempDir, `proj-${p}`);
        await mkdir(join(proj, 'nested', 'deep'), { recursive: true });
        for (let f = 0; f < 6; f++) {
          const filePath = join(proj, f % 2 === 0 ? 'nested' : join('nested', 'deep'), `file-${f}.log`);
          const content = 'a'.repeat((p + 1) * 100 + f * 17);
          await writeFile(filePath, content, 'utf-8');
          expectedBytes += Buffer.byteLength(content, 'utf-8');
          expectedPaths.add(filePath);
        }
      }
      await mkdir(join(tempDir, 'empty-dir'), { recursive: true });

      const total = await dirSize(tempDir, 6);
      const paths = await listFilesRecursive(tempDir, 6);
      const stats = await listFilesWithStats(tempDir, 6);

      expect(total).toBe(expectedBytes);
      expect(new Set(paths)).toEqual(expectedPaths);
      expect(new Set(stats.map(s => s.path))).toEqual(expectedPaths);
      expect(stats.reduce((sum, s) => sum + s.size, 0)).toBe(expectedBytes);
    });
  });

  describe('single-pass LogSnapshot reuse', () => {
    it('collectLogSnapshot captures sizes, stale sessions, oversized files, and mtime in one walk', async () => {
      const projectsRoot = join(tempDir, 'projects');
      const projA = join(projectsRoot, 'proj-a');
      const projEmpty = join(projectsRoot, 'proj-empty');
      const staleUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      const staleDir = join(projA, staleUuid);
      const memoryDir = join(projA, 'memory');

      await mkdir(staleDir, { recursive: true });
      await mkdir(memoryDir, { recursive: true });
      await mkdir(projEmpty, { recursive: true });

      const staleFile = join(projA, '11111111-2222-3333-4444-555555555555.jsonl');
      await writeFile(staleFile, 'stale-transcript');
      const staleDirFile = join(staleDir, 'chunk.json');
      await writeFile(staleDirFile, 'old-session-data');
      const memoryFile = join(memoryDir, 'MEMORY.md');
      await writeFile(memoryFile, 'protected-memory');

      const oldDate = new Date(Date.now() - 10 * 86400000);
      await utimes(staleFile, oldDate, oldDate);
      await utimes(staleDir, oldDate, oldDate);
      await utimes(staleDirFile, oldDate, oldDate);
      await utimes(memoryDir, oldDate, oldDate);
      await utimes(memoryFile, oldDate, oldDate);

      const snapshot = await collectLogSnapshot(projectsRoot);
      const expectedTotal =
        Buffer.byteLength('stale-transcript') +
        Buffer.byteLength('old-session-data') +
        Buffer.byteLength('protected-memory');

      expect(snapshot.exists).toBe(true);
      expect(snapshot.totalBytes).toBe(expectedTotal);
      expect(snapshot.projectDirs.has(projA)).toBe(true);
      expect(snapshot.projectDirs.has(projEmpty)).toBe(true);
      expect(snapshot.projectDirs.get(projEmpty)).toBe(0);
      expect(snapshot.files.length).toBe(3);

      // Now add a new huge file on disk AFTER the snapshot was taken.
      // Passing the pre-collected snapshot must NOT see it (proves zero re-walk).
      await writeFile(join(projA, 'late-file.log'), 'z'.repeat(1024 * 1024));

      const report = await scanLogs(DEFAULT_CONFIG, snapshot, 100);
      expect(report.claudeProjectsSizeMB).toBe(Math.round((expectedTotal / (1024 * 1024)) * 100) / 100);
      expect(report.entries.some(e => e.path === projEmpty)).toBe(true);
      expect(report.actions.some(a => a.detail.includes('2 stale session(s)'))).toBe(true);

      const signals = await checkActivitySignals([], null, snapshot);
      const expectedAge = Math.round((Date.now() - snapshot.mostRecentMtimeMs) / 1000);
      expect(Math.abs(signals.logLastModifiedSecondsAgo - expectedAge)).toBeLessThanOrEqual(2);
    });

    it('returns empty snapshot for missing directory', async () => {
      const snapshot = await collectLogSnapshot(join(tempDir, 'does-not-exist'));
      expect(snapshot.exists).toBe(false);
      expect(snapshot.totalBytes).toBe(0);
      expect(snapshot.files).toEqual([]);
      expect(snapshot.mostRecentMtimeMs).toBe(0);
    });

    it('[af37f477] fixLogs and cleanStaleSessions reuse pre-collected LogSnapshot without re-walking project directories', async () => {
      process.env.HOME = tempDir;
      process.env.USERPROFILE = tempDir;
      const projectsRoot = join(tempDir, '.claude', 'projects');
      const projA = join(projectsRoot, 'proj-a');
      const staleUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      const staleDir = join(projA, staleUuid);
      await mkdir(staleDir, { recursive: true });

      const staleFile = join(projA, '11111111-2222-3333-4444-555555555555.jsonl');
      await writeFile(staleFile, 'stale-transcript');
      const staleDirFile = join(staleDir, 'chunk.json');
      await writeFile(staleDirFile, 'old-session-data');

      const oldDate = new Date(Date.now() - 10 * 86400000);
      await utimes(staleFile, oldDate, oldDate);
      await utimes(staleDir, oldDate, oldDate);
      await utimes(staleDirFile, oldDate, oldDate);

      const snapshot = await collectLogSnapshot(projectsRoot);

      // Create a SECOND stale transcript AFTER the snapshot was taken.
      // Because fixLogs + cleanStaleSessions must reuse `snapshot` instead of
      // re-reading project directories, this post-snapshot file must NOT be touched.
      const lateStale = join(projA, '22222222-3333-4444-5555-666666666666.jsonl');
      await writeFile(lateStale, 'late-stale');
      await utimes(lateStale, oldDate, oldDate);

      const actions = await fixLogs(DEFAULT_CONFIG, false, snapshot, 100);
      const cleanedTargets = actions.filter(a => a.type === 'cleaned').map(a => a.target);
      expect(cleanedTargets).toContain(staleFile);
      expect(cleanedTargets).toContain(staleDir);
      expect(cleanedTargets).not.toContain(lateStale);

      // Direct cleanStaleSessions with empty preScanned children is a zero-walk no-op
      const emptySnap = {
        ...snapshot,
        projectChildren: new Map([[projA, []]]),
      };
      const none = await cleanStaleSessions(projA, false, emptySnap);
      expect(none).toEqual([]);
      // Late stale file still exists on disk
      expect((await stat(lateStale)).isFile()).toBe(true);
    });
  });

  describe('tailFile chunked UTF-8 safety and parity', () => {
    it('matches split-slice semantics on edge cases', async () => {
      const cases = [
        { name: 'empty', content: '' },
        { name: 'single-nl', content: '\n' },
        { name: 'double-nl', content: '\n\n' },
        { name: 'trailing-nl', content: 'a\nb\nc\n' },
        { name: 'no-trailing-nl', content: 'a\nb\nc' },
        { name: 'crlf', content: 'a\r\nb\r\nc\r\n' },
        { name: 'single-long-line', content: 'x'.repeat(2000) },
      ];

      for (const tc of cases) {
        const f = join(tempDir, `${tc.name}.log`);
        await writeFile(f, tc.content, 'utf-8');
        for (const n of [1, 2, 3, 5, 10]) {
          const expected = tc.content.split('\n').slice(-n).join('\n');
          const actual = await tailFile(f, n, 7); // force many tiny chunk boundaries
          expect(actual).toBe(expected);
        }
      }
    });

    it('preserves multi-byte UTF-8 characters split exactly across 64KB chunk boundary', async () => {
      const filePath = join(tempDir, 'utf8-boundary.log');
      const chunkSize = 64 * 1024;
      // Place 4-byte emoji (F0 9F 8E 89) starting at byte 65534 so 2 bytes sit in chunk 1
      // and 2 bytes sit in chunk 2.
      const prefix = 'a'.repeat(chunkSize - 2);
      const line1 = `${prefix}🎉-end-of-line-1`;
      const line2 = 'second-line-日本語-🚀';
      const line3 = 'third-line';
      const content = `${line1}\n${line2}\n${line3}`;
      await writeFile(filePath, content, 'utf-8');

      const tailed = await tailFile(filePath, 3, chunkSize);
      expect(tailed).toBe(content);
      expect(tailed).not.toContain('\uFFFD');
    });
  });

  describe('trimFileToLines streaming constant-memory rewrite', () => {
    it('trims multi-MB file identically, preserves UTF-8 boundaries, and leaves no temp files', async () => {
      const filePath = join(tempDir, 'huge.log');
      const lines: string[] = [];
      for (let i = 0; i < 20000; i++) {
        lines.push(`${i}: payload-🚀-日本語-${'x'.repeat(80)}`);
      }
      const content = lines.join('\n');
      await writeFile(filePath, content, 'utf-8');
      const beforeSize = (await stat(filePath)).size;
      expect(beforeSize).toBeGreaterThan(2 * 1024 * 1024);

      const keep = 250;
      const expected = lines.slice(-keep).join('\n');
      const newSize = await trimFileToLines(filePath, keep, 16 * 1024);
      const actual = await readFile(filePath, 'utf-8');

      expect(actual).toBe(expected);
      expect(actual).not.toContain('\uFFFD');
      expect(newSize).toBe(Buffer.byteLength(expected, 'utf-8'));

      const entries = await readdir(tempDir);
      expect(entries).toEqual(['huge.log']);
    });

    it('trims double-newline file to empty string cleanly', async () => {
      const filePath = join(tempDir, 'nl.log');
      await writeFile(filePath, '\n\n', 'utf-8');
      const newSize = await trimFileToLines(filePath, 1, 1);
      expect(newSize).toBe(0);
      expect(await readFile(filePath, 'utf-8')).toBe('');
    });

    it('leaves file untouched when line count <= keepLines', async () => {
      const filePath = join(tempDir, 'short.log');
      await writeFile(filePath, 'one\ntwo\nthree', 'utf-8');
      const before = await stat(filePath);
      const newSize = await trimFileToLines(filePath, 5, 4);
      const after = await stat(filePath);
      expect(newSize).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);
    });
  });

  describe('JSONL tail readers (readJsonlTail, readJournal, readIncidentLog)', () => {
    it('returns exact last N valid entries across chunk boundaries, UTF-8, and corrupt lines', async () => {
      const filePath = join(tempDir, 'events.jsonl');
      const records: Array<{ id: number; msg: string }> = [];
      const rawLines: string[] = [];

      for (let i = 0; i < 400; i++) {
        const rec = { id: i, msg: `entry-${i}-🌍-テスト-${'m'.repeat(200)}` };
        records.push(rec);
        rawLines.push(JSON.stringify(rec));
        if (i % 37 === 0) {
          rawLines.push('{corrupt-json-line');
          rawLines.push('   ');
        }
      }
      // Also append corrupt and blank lines right at EOF
      rawLines.push('not-valid-json');
      rawLines.push('');

      await writeFile(filePath, rawLines.join('\n') + '\n', 'utf-8');

      const tail = await readJsonlTail<{ id: number; msg: string }>(filePath, 15, 1024);
      expect(tail).toEqual(records.slice(-15));

      const count = await countJsonlEntries(filePath);
      expect(count).toBe(records.length);

      const all = await readJsonlTail<{ id: number; msg: string }>(filePath);
      expect(all).toEqual(records);
    });

    it('handles single JSONL line longer than chunk size', async () => {
      const filePath = join(tempDir, 'wide.jsonl');
      const big = { id: 1, pad: 'w'.repeat(4000) };
      const small = { id: 2, pad: 'ok' };
      await writeFile(filePath, JSON.stringify(big) + '\n' + JSON.stringify(small) + '\n', 'utf-8');

      const tail2 = await readJsonlTail<typeof big>(filePath, 2, 256);
      expect(tail2).toEqual([big, small]);

      const tail1 = await readJsonlTail<typeof big>(filePath, 1, 256);
      expect(tail1).toEqual([small]);
    });

    it('readJournal and readIncidentLog read trailing entries from isolated home', async () => {
      const fakeHome = join(tempDir, 'fake-home');
      await mkdir(fakeHome, { recursive: true });
      process.env.HOME = fakeHome;
      process.env.USERPROFILE = fakeHome;

      for (let i = 0; i < 12; i++) {
        await writeJournalEntry({
          timestamp: new Date(1700000000000 + i * 1000).toISOString(),
          action: 'test',
          detail: `entry-${i}`,
        });
      }
      const last3 = await readJournal(3);
      expect(last3.map(e => e.detail)).toEqual(['entry-9', 'entry-10', 'entry-11']);

      const tracker = new IncidentTracker();
      for (let i = 0; i < 8; i++) {
        await tracker.update('warn', `inc-${i}`);
        await tracker.update('ok', '');
      }
      const incLast2 = await readIncidentLog(2);
      expect(incLast2.map(e => e.reason)).toEqual(['inc-6', 'inc-7']);
      expect(getGuardianDataPath()).toContain(fakeHome);
    });
  });

  describe('getDiskFreeGB native statfs (zero subprocess fork)', () => {
    it('returns positive free GB without spawning a subprocess', async () => {
      execFileSpyState.count = 0;
      const freeGB = await getDiskFreeGB(tempDir);
      expect(freeGB).toBeGreaterThan(0);
      expect(execFileSpyState.count).toBe(0);
    });
  });

  describe('LogActivityTracker incremental watch polling', () => {
    it('avoids re-stating historical files on steady-state polls while tracking active writes and new files', async () => {
      const projectsRoot = join(tempDir, 'watch-projects');
      const projA = join(projectsRoot, 'proj-a');
      const projB = join(projectsRoot, 'proj-b');
      await mkdir(projA, { recursive: true });
      await mkdir(projB, { recursive: true });

      // Create 30 historical files across projA and projB (old mtimes)
      const oldDate = new Date(Date.now() - 2 * 3600_000);
      let historicalBytes = 0;
      for (let i = 0; i < 15; i++) {
        const fA = join(projA, `hist-a-${i}.jsonl`);
        const fB = join(projB, `hist-b-${i}.jsonl`);
        await writeFile(fA, 'a'.repeat(100));
        await writeFile(fB, 'b'.repeat(120));
        await utimes(fA, oldDate, oldDate);
        await utimes(fB, oldDate, oldDate);
        historicalBytes += 220;
      }

      // Create 1 active log file in projA
      const activeFile = join(projA, 'active.jsonl');
      await writeFile(activeFile, 'hello');
      const initialExpectedBytes = historicalBytes + 5;

      const tracker = new LogActivityTracker({
        fullScanIntervalMs: 60_000,
        activeWindowMs: 10 * 60_000,
      });

      const t0 = Date.now();
      // Poll 1: cold start full scan
      const p1 = await tracker.poll(projectsRoot, t0);
      expect(p1.exists).toBe(true);
      expect(p1.fullScan).toBe(true);
      expect(p1.totalBytes).toBe(initialExpectedBytes);
      expect(p1.mostRecentMtimeMs).toBeGreaterThan(0);
      expect(p1.statCount).toBeGreaterThanOrEqual(33);

      // Poll 2 (2s later): incremental poll — must NOT stat the 30 historical files
      const p2 = await tracker.poll(projectsRoot, t0 + 2000);
      expect(p2.exists).toBe(true);
      expect(p2.fullScan).toBe(false);
      expect(p2.totalBytes).toBe(initialExpectedBytes);
      expect(p2.statCount).toBeLessThanOrEqual(5); // root + 2 project dirs + 1 active file

      // Append to active file and bump its mtime -> incremental poll picks up exact delta
      const newerTime = new Date(t0 + 4000);
      await writeFile(activeFile, 'hello-world-more-data');
      await utimes(activeFile, newerTime, newerTime);
      const p3 = await tracker.poll(projectsRoot, t0 + 4000);
      expect(p3.fullScan).toBe(false);
      expect(p3.totalBytes).toBe(historicalBytes + Buffer.byteLength('hello-world-more-data'));
      expect(p3.mostRecentMtimeMs).toBeGreaterThanOrEqual(p1.mostRecentMtimeMs);

      // Create a new file in projB -> projB dir mtime changes, only projB is rescanned
      const newFileB = join(projB, 'fresh-session.jsonl');
      await writeFile(newFileB, 'new-session');
      await utimes(projB, new Date(t0 + 6000), new Date(t0 + 6000));
      const p4 = await tracker.poll(projectsRoot, t0 + 6000);
      expect(p4.fullScan).toBe(false);
      expect(p4.totalBytes).toBe(
        historicalBytes + Buffer.byteLength('hello-world-more-data') + Buffer.byteLength('new-session'),
      );

      // Delete active file -> incremental poll subtracts its size
      await rm(activeFile);
      const p5 = await tracker.poll(projectsRoot, t0 + 8000);
      expect(p5.fullScan).toBe(false);
      expect(p5.totalBytes).toBe(historicalBytes + Buffer.byteLength('new-session'));

      // Periodic full reconcile after fullScanIntervalMs
      const p6 = await tracker.poll(projectsRoot, t0 + 65_000);
      expect(p6.fullScan).toBe(true);
      expect(p6.totalBytes).toBe(historicalBytes + Buffer.byteLength('new-session'));

      // Manual invalidate forces full scan on next poll
      tracker.invalidate();
      const p7 = await tracker.poll(projectsRoot, t0 + 67_000);
      expect(p7.fullScan).toBe(true);
    });

    it('handles missing directory and deleted project directory cleanly', async () => {
      const tracker = new LogActivityTracker({ fullScanIntervalMs: 60_000 });
      const missing = await tracker.poll(join(tempDir, 'nonexistent-root'), Date.now());
      expect(missing.exists).toBe(false);
      expect(missing.totalBytes).toBe(0);
      expect(missing.mostRecentMtimeMs).toBe(0);

      const root = join(tempDir, 'removable-root');
      const proj = join(root, 'proj-1');
      await mkdir(proj, { recursive: true });
      await writeFile(join(proj, 'a.log'), '12345');

      const t0 = Date.now();
      const first = await tracker.poll(root, t0);
      expect(first.totalBytes).toBe(5);

      await rm(proj, { recursive: true, force: true });
      // Keep root mtime identical if OS updated it, or let either full/incremental handle it
      const after = await tracker.poll(root, t0 + 2000);
      expect(after.exists).toBe(true);
      expect(after.totalBytes).toBe(0);
    });
  });
});
