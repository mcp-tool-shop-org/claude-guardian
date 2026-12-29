import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, readdir } from 'fs/promises';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  collectSystemInfo,
  formatDoctorReport,
  validateOutputPath,
  validateBundleOutputPath,
} from '../src/doctor.js';
import type { DoctorSummary } from '../src/doctor.js';
import type { PreflightResult } from '../src/types.js';
import { createMcpServer } from '../src/mcp-server.js';
import { getGuardianDataPath } from '../src/defaults.js';

describe('doctor', () => {
  describe('collectSystemInfo', () => {
    it('returns valid system information', () => {
      const info = collectSystemInfo(50.5);
      expect(info.platform).toBeTruthy();
      expect(info.release).toBeTruthy();
      expect(info.arch).toBeTruthy();
      expect(info.totalMemoryGB).toBeGreaterThan(0);
      expect(info.freeMemoryGB).toBeGreaterThan(0);
      expect(info.cpuCores).toBeGreaterThan(0);
      expect(info.diskFreeGB).toBe(50.5);
      expect(info.nodeVersion).toMatch(/^v\d+/);
    });
  });

  describe('formatDoctorReport', () => {
    it('formats a complete report', () => {
      const preflightResult: PreflightResult = {
        diskFreeGB: 80,
        diskFreeWarning: false,
        claudeProjectsPath: '/home/user/.claude/projects',
        claudeProjectsSizeMB: 150,
        entries: [],
        actions: [
          { type: 'warning', target: '/a/b', detail: 'Big dir' },
        ],
      };

      const summary: DoctorSummary = {
        timestamp: '2026-02-27T00:00:00.000Z',
        system: {
          platform: 'win32',
          release: '10.0.26300',
          arch: 'x64',
          totalMemoryGB: 32,
          freeMemoryGB: 16,
          cpuModel: 'Test CPU',
          cpuCores: 8,
          diskFreeGB: 80,
          nodeVersion: 'v22.0.0',
        },
        claudeProjects: preflightResult,
        biggestFiles: [
          { path: '/home/.claude/projects/foo/history.jsonl', sizeMB: 45 },
          { path: '/home/.claude/projects/bar/data.json', sizeMB: 12 },
        ],
        journalEntries: 25,
        recentJournal: [
          { timestamp: '2026-02-26T10:00:00Z', action: 'trimmed', detail: 'Trimmed 50MB → 10MB' },
          { timestamp: '2026-02-27T08:00:00Z', action: 'rotated', detail: 'Compressed 30MB → 3MB' },
        ],
        handleCounts: [],
        processSnapshot: {
          timestamp: '2026-02-27T00:00:00.000Z',
          processes: [
            { pid: 123, name: 'claude', cpuPercent: 25, memoryMB: 512, uptimeSeconds: 3600, handleCount: 150 },
          ],
          activitySignals: { logLastModifiedSecondsAgo: 5, cpuActive: true, sources: ['log-mtime', 'cpu'] },
        },
        timeline: [
          { timestamp: '2026-02-27T00:00:00.000Z', type: 'risk_change', detail: 'Current risk: ok | attention: none' },
        ],
      };

      const report = formatDoctorReport(summary);

      expect(report).toContain('Claude Guardian Doctor Report');
      expect(report).toContain('Platform: win32');
      expect(report).toContain('Memory: 16GB free / 32GB total');
      expect(report).toContain('Test CPU (8 cores)');
      expect(report).toContain('Total size: 150MB');
      expect(report).toContain('Issues: 1');
      expect(report).toContain('history.jsonl: 45MB');
      expect(report).toContain('25 entries');
      expect(report).toContain('trimmed');
      expect(report).toContain('rotated');
      // Phase 3: process snapshot and timeline
      expect(report).toContain('Process Snapshot:');
      expect(report).toContain('PID 123');
      expect(report).toContain('Timeline:');
    });

    it('handles empty state gracefully', () => {
      const summary: DoctorSummary = {
        timestamp: '2026-02-27T00:00:00.000Z',
        system: collectSystemInfo(100),
        claudeProjects: {
          diskFreeGB: 100,
          diskFreeWarning: false,
          claudeProjectsPath: null,
          claudeProjectsSizeMB: 0,
          entries: [],
          actions: [],
        },
        biggestFiles: [],
        journalEntries: 0,
        recentJournal: [],
        handleCounts: [],
        processSnapshot: {
          timestamp: '2026-02-27T00:00:00.000Z',
          processes: [],
          activitySignals: { logLastModifiedSecondsAgo: -1, cpuActive: false, sources: [] },
        },
        timeline: [],
      };

      const report = formatDoctorReport(summary);
      expect(report).toContain('Total size: 0MB');
      expect(report).toContain('Issues: 0');
      expect(report).toContain('0 entries');
    });
  });

  describe('validateOutputPath', () => {
    it('accepts paths within home directory', () => {
      const home = homedir();
      const validPath = join(home, '.claude-guardian', 'bundle.zip');
      expect(validateOutputPath(validPath)).toBe(validPath);
    });

    it('rejects paths outside home directory', () => {
      expect(() => validateOutputPath('/etc/passwd')).toThrow('must be within the user home directory');
    });

    it('rejects path traversal attempts', () => {
      const home = homedir();
      const traversal = join(home, '..', '..', 'etc', 'passwd');
      expect(() => validateOutputPath(traversal)).toThrow('must be within the user home directory');
    });

    it('normalizes paths before validation', () => {
      const home = homedir();
      const withDots = join(home, 'subdir', '..', '.claude-guardian', 'bundle.zip');
      const result = validateOutputPath(withDots);
      expect(result).not.toContain('..');
    });
  });

  describe('guardian_doctor MCP path & symlink security', () => {
    let tempRoot: string;
    let fakeHome: string;
    let outsideDir: string;
    let origHome: string | undefined;
    let origUserProfile: string | undefined;

    beforeEach(async () => {
      tempRoot = await mkdtemp(join(tmpdir(), 'guardian-doc-sec-'));
      fakeHome = join(tempRoot, 'home');
      outsideDir = join(tempRoot, 'outside');
      await mkdir(join(fakeHome, '.claude-guardian'), { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      origHome = process.env.HOME;
      origUserProfile = process.env.USERPROFILE;
      process.env.HOME = fakeHome;
      process.env.USERPROFILE = fakeHome;
    });

    afterEach(async () => {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = origUserProfile;
      await rm(tempRoot, { recursive: true, force: true });
    });

    async function callDoctor(outputPath?: string) {
      const server = createMcpServer();
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'sec-test-client', version: '1.0.0' });
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      try {
        return await client.callTool({
          name: 'guardian_doctor',
          arguments: outputPath === undefined ? {} : { outputPath },
        });
      } finally {
        await server.close();
      }
    }

    it('rejects arbitrary paths outside the guardian data directory (even inside homedir)', async () => {
      const outsideButInHome = join(fakeHome, 'evil.zip');
      const res = await callDoctor(outsideButInHome);
      expect(res.isError).toBe(true);
      const text = (res.content as Array<{ type: string; text: string }>)[0].text;
      expect(text).toContain('must be within the guardian data directory');
    });

    it('rejects overwriting an existing file inside the guardian data directory', async () => {
      const existingZip = join(getGuardianDataPath(), 'existing.zip');
      await writeFile(existingZip, 'do-not-overwrite', 'utf-8');

      const res = await callDoctor(existingZip);
      expect(res.isError).toBe(true);
      const text = (res.content as Array<{ type: string; text: string }>)[0].text;
      expect(text).toContain('already exists and will not be overwritten');
      expect(await readFile(existingZip, 'utf-8')).toBe('do-not-overwrite');
    });

    it('rejects non-.zip targets inside the guardian data directory', async () => {
      const nonZip = join(getGuardianDataPath(), 'notes.txt');
      const res = await callDoctor(nonZip);
      expect(res.isError).toBe(true);
      const text = (res.content as Array<{ type: string; text: string }>)[0].text;
      expect(text).toContain('must end with .zip');
    });

    it('rejects symlink directory escape (junction on Windows, dir symlink on POSIX)', async () => {
      const targetSecret = join(outsideDir, 'secret.txt');
      await writeFile(targetSecret, 'untouched', 'utf-8');

      const linkDir = join(getGuardianDataPath(), 'escape-dir');
      await symlink(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

      const escapedBundle = join(linkDir, 'bundle.zip');
      const res = await callDoctor(escapedBundle);
      expect(res.isError).toBe(true);
      const text = (res.content as Array<{ type: string; text: string }>)[0].text;
      expect(text).toMatch(/symbolic link|must resolve within/);
      expect(await readdir(outsideDir)).toEqual(['secret.txt']);
      expect(await readFile(targetSecret, 'utf-8')).toBe('untouched');
    });

    it('rejects symlink file target when file symlinks are supported', async () => {
      const targetFile = join(outsideDir, 'victim.zip');
      await writeFile(targetFile, 'victim-content', 'utf-8');
      const linkFile = join(getGuardianDataPath(), 'link.zip');

      let created = false;
      try {
        await symlink(targetFile, linkFile, 'file');
        created = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EPERM') throw err;
      }

      if (created) {
        const res = await callDoctor(linkFile);
        expect(res.isError).toBe(true);
        const text = (res.content as Array<{ type: string; text: string }>)[0].text;
        expect(text).toContain('symbolic link');
        expect(await readFile(targetFile, 'utf-8')).toBe('victim-content');
      } else {
        // Windows without Developer Mode blocks unprivileged file symlinks;
        // still assert validateBundleOutputPath enforces parent junction escape.
        const linkDir = join(getGuardianDataPath(), 'escape-parent');
        await symlink(outsideDir, linkDir, 'junction');
        await expect(
          validateBundleOutputPath(join(linkDir, 'victim.zip'), {
            allowedRoot: getGuardianDataPath(),
            rootLabel: 'the guardian data directory',
            requireZip: true,
          }),
        ).rejects.toThrow(/symbolic link|must resolve within/);
      }
    });

    it('allows creating a new .zip bundle inside the guardian data directory', { timeout: 20000 }, async () => {
      const validZip = join(getGuardianDataPath(), 'legit-bundle.zip');
      const res = await callDoctor(validZip);
      expect(res.isError).toBeFalsy();
      const text = (res.content as Array<{ type: string; text: string }>)[0].text;
      expect(text).toContain(`Bundle saved: ${validZip}`);

      const bytes = await readFile(validZip);
      expect(bytes.length).toBeGreaterThan(22);
      // ZIP local file header magic: PK\x03\x04
      expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    });
  });
});
