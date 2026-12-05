import { describe, it, expect, beforeAll } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// End-to-end guard for the preflight CLI flags, run against the built
// dist/cli.js — the exact surface the Dogfood workflow exercises
// (`node dist/cli.js preflight --dry-run`). Regression test for
// "error: unknown option '--dry-run'" (run 46649150149).

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const cli = join(repoRoot, 'dist', 'cli.js');

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args], { cwd: repoRoot }, (err, stdout, stderr) => {
      const code = err && typeof (err as { code?: unknown }).code === 'number'
        ? (err as { code: number }).code
        : err ? 1 : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

describe('preflight CLI flags (e2e against dist/cli.js)', () => {
  beforeAll(() => {
    // CI builds before `npm test`; build on demand so the test is self-contained.
    if (!existsSync(cli)) {
      execFileSync('npm', ['run', 'build'], { cwd: repoRoot, stdio: 'ignore', shell: true });
    }
  }, 120_000);

  it('accepts --dry-run and exits 0 (report-only, no error)', async () => {
    const { code, stdout, stderr } = await runCli(['preflight', '--dry-run']);
    expect(stderr).not.toContain("unknown option '--dry-run'");
    expect(stdout).toContain('Claude Guardian Preflight');
    expect(code).toBe(0);
  }, 30_000);

  it('lists --dry-run in preflight --help', async () => {
    const { stdout } = await runCli(['preflight', '--help']);
    expect(stdout).toContain('--dry-run');
  }, 30_000);

  it('rejects --dry-run together with --fix (mutually exclusive, exit 1)', async () => {
    const { code, stderr } = await runCli(['preflight', '--dry-run', '--fix']);
    expect(stderr).toContain('mutually exclusive');
    expect(code).toBe(1);
  }, 30_000);
});
