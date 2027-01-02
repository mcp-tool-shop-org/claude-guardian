import { describe, it, expect, beforeEach } from 'vitest';
import { writeFile, mkdir, rm, mkdtemp, stat, readFile } from 'fs/promises';
import { join, resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';
import { withBudgetLock, emptyBudget, writeBudget, readBudget } from '../src/budget-store.js';
import { Budget, budgetDataEqual } from '../src/budget.js';
import { syncBudgetForPoll } from '../src/watch-daemon.js';
import { IncidentTracker } from '../src/incident.js';
import { tailFile } from '../src/fs-utils.js';
import { findClaudeProcesses, checkActivitySignals } from '../src/process-monitor.js';

describe('watch-daemon concerns', () => {
  describe('withBudgetLock serialization', () => {
    it('serializes concurrent operations', async () => {
      const order: number[] = [];

      // Launch 3 concurrent tasks. Without the lock, they'd interleave.
      // With the lock, they execute sequentially in queue order.
      await Promise.all([
        withBudgetLock(async () => {
          order.push(1);
          // Simulate async work
          await new Promise(resolve => setTimeout(resolve, 10));
          order.push(2);
        }),
        withBudgetLock(async () => {
          order.push(3);
          await new Promise(resolve => setTimeout(resolve, 10));
          order.push(4);
        }),
        withBudgetLock(async () => {
          order.push(5);
          await new Promise(resolve => setTimeout(resolve, 10));
          order.push(6);
        }),
      ]);

      // Each task must complete before the next starts
      // So we should see [1,2,3,4,5,6] — never interleaved like [1,3,5,2,4,6]
      expect(order).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it('returns the callback result', async () => {
      const result = await withBudgetLock(async () => 42);
      expect(result).toBe(42);
    });

    it('lock releases even when callback throws', async () => {
      // First call throws
      await expect(
        withBudgetLock(async () => {
          throw new Error('boom');
        })
      ).rejects.toThrow('boom');

      // Second call should still work (lock was released)
      const result = await withBudgetLock(async () => 'ok');
      expect(result).toBe('ok');
    });

    it('serializes budget acquire to prevent double-grant', async () => {
      // In-memory only — no file I/O, pure logic test
      let sharedData = emptyBudget(); // cap=4

      const results = await Promise.all([
        withBudgetLock(async () => {
          const budget = new Budget(sharedData);
          const result = budget.acquire(3, 60, 'task-a');
          sharedData = budget.getData();
          return result;
        }),
        withBudgetLock(async () => {
          const budget = new Budget(sharedData);
          const result = budget.acquire(3, 60, 'task-b');
          if (result.granted) sharedData = budget.getData();
          return result;
        }),
      ]);

      // First: granted (3/4 used). Second: denied (only 1 available).
      expect(results[0].granted).toBe(true);
      expect(results[1].granted).toBe(false);
    });
  });

  describe('IncidentTracker async update', () => {
    let tracker: IncidentTracker;

    beforeEach(() => {
      tracker = new IncidentTracker();
    });

    it('update returns a promise', async () => {
      const result = tracker.update('warn', 'test');
      expect(result).toBeInstanceOf(Promise);
      const incident = await result;
      expect(incident).not.toBeNull();
      expect(incident!.peakLevel).toBe('warn');
    });

    it('close writes incident log without unhandled rejection', async () => {
      await tracker.update('warn', 'test reason');
      // Closing should await appendIncidentLog internally
      const closed = await tracker.update('ok', '');
      expect(closed).not.toBeNull();
      expect(closed!.closedAt).not.toBeNull();
      expect(tracker.getActive()).toBeNull();
    });
  });

  describe('JSONL corrupt line resilience', () => {
    it('readJournal skips corrupt lines', async () => {
      const { readJournal } = await import('../src/fs-utils.js');
      // Should never throw, even if file doesn't exist
      const entries = await readJournal();
      expect(Array.isArray(entries)).toBe(true);
    });

    it('readIncidentLog skips corrupt lines', async () => {
      const { readIncidentLog } = await import('../src/incident.js');
      // Should never throw
      const entries = await readIncidentLog();
      expect(Array.isArray(entries)).toBe(true);
    });
  });

  describe('full UUID lease IDs', () => {
    it('lease IDs are full UUIDs', () => {
      const data = emptyBudget();
      const budget = new Budget(data);
      const result = budget.acquire(1, 60, 'test');
      expect(result.granted).toBe(true);
      // Full UUID format: 8-4-4-4-12 hex chars
      expect(result.lease!.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
      );
    });

    it('each lease gets a unique ID', () => {
      const data = emptyBudget();
      const budget = new Budget(data);
      const r1 = budget.acquire(1, 60, 'a');
      const r2 = budget.acquire(1, 60, 'b');
      expect(r1.lease!.id).not.toBe(r2.lease!.id);
    });
  });

  describe('pollInProgress guard (unit logic)', () => {
    it('prevents overlapping execution', async () => {
      let pollInProgress = false;
      let overlapDetected = false;
      let completedPolls = 0;

      const poll = async () => {
        if (pollInProgress) {
          overlapDetected = true;
          return;
        }
        pollInProgress = true;
        try {
          await new Promise(resolve => setTimeout(resolve, 50));
          completedPolls++;
        } finally {
          pollInProgress = false;
        }
      };

      // Fire 3 polls simultaneously — only 1 should execute, others skip
      await Promise.all([poll(), poll(), poll()]);

      expect(overlapDetected).toBe(true);
      expect(completedPolls).toBe(1);
    });
  });

  describe('findClaudeProcesses returns FindProcessesResult (E6)', () => {
    it('returns an object with processes array and enumerationError', { timeout: 20_000 }, async () => {
      const result = await findClaudeProcesses();
      expect(result).toHaveProperty('processes');
      expect(result).toHaveProperty('enumerationError');
      expect(Array.isArray(result.processes)).toBe(true);
      // On a normal system, enumeration should succeed (error = null)
      expect(result.enumerationError).toBeNull();
    });

    it('checkActivitySignals propagates enumerationError', async () => {
      const signals = await checkActivitySignals([], 'test error');
      expect(signals.lastEnumerationError).toBe('test error');
    });

    it('checkActivitySignals defaults to null when no error', async () => {
      const signals = await checkActivitySignals([]);
      expect(signals.lastEnumerationError).toBeNull();
    });
  });

  describe('tailFile reverse-seek (E7)', () => {
    const testDir = join(tmpdir(), 'guardian-tail-test-' + process.pid);

    beforeEach(async () => {
      await mkdir(testDir, { recursive: true });
    });

    it('returns last N lines from a small file', async () => {
      const filePath = join(testDir, 'small.txt');
      const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
      await writeFile(filePath, lines.join('\n'), 'utf-8');

      const result = await tailFile(filePath, 5);
      const resultLines = result.split('\n');
      expect(resultLines).toContain('line 20');
      expect(resultLines).toContain('line 16');
    });

    it('returns last N lines from a large file (>1MB)', async () => {
      const filePath = join(testDir, 'large.txt');
      // Create a file > 1MB with numbered lines
      const lineContent = 'x'.repeat(100); // 100 chars per line
      const lineCount = 15000; // ~1.5MB
      const lines = Array.from({ length: lineCount }, (_, i) => `${i + 1}: ${lineContent}`);
      await writeFile(filePath, lines.join('\n'), 'utf-8');

      const result = await tailFile(filePath, 10);
      const resultLines = result.split('\n').filter(Boolean);
      expect(resultLines.length).toBeLessThanOrEqual(10);
      expect(resultLines[resultLines.length - 1]).toContain(`${lineCount}:`);
    });

    it('returns empty string for nonexistent file', async () => {
      const result = await tailFile(join(testDir, 'nope.txt'), 10);
      expect(result).toBe('');
    });

    // Cleanup
    it('cleanup test dir', async () => {
      await rm(testDir, { recursive: true, force: true });
    });
  });

  describe('syncBudgetForPoll no-op skip & budgetDataEqual', () => {
    it('detects identical vs mutated budget snapshots accurately', () => {
      const a = emptyBudget();
      const b = new Budget(a).getData();
      expect(budgetDataEqual(a, b)).toBe(true);

      const withCapDiff = { ...b, currentCap: 2 };
      expect(budgetDataEqual(a, withCapDiff)).toBe(false);

      const budget = new Budget(a);
      budget.acquire(1, 60, 'work');
      const c = budget.getData();
      expect(budgetDataEqual(a, c)).toBe(false);
      expect(budgetDataEqual(c, new Budget(c).getData())).toBe(true);

      const mutatedLease = { ...c, leases: [{ ...c.leases[0], reason: 'other' }] };
      expect(budgetDataEqual(c, mutatedLease)).toBe(false);
    });

    it('initializes missing budget.json once and skips disk writes on unchanged polls', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'guardian-budget-sync-'));
      const budgetPath = join(dir, 'budget.json');
      try {
        const t0 = 1_700_000_000_000;
        // 1. Cold start: file does not exist -> writes once
        const first = await syncBudgetForPoll('ok', t0, budgetPath);
        expect(first.written).toBe(true);
        expect(first.capChanged).toBe(false);
        expect(first.expired).toEqual([]);

        const statAfterFirst = await stat(budgetPath);

        // 2. Steady-state ok poll -> no write, mtime unchanged
        const second = await syncBudgetForPoll('ok', t0 + 2000, budgetPath);
        expect(second.written).toBe(false);
        expect(second.capChanged).toBe(false);
        const statAfterSecond = await stat(budgetPath);
        expect(statAfterSecond.mtimeMs).toBe(statAfterFirst.mtimeMs);

        // 3. Risk escalates to warn -> cap changes 4 -> 2, writes once
        const warn1 = await syncBudgetForPoll('warn', t0 + 4000, budgetPath);
        expect(warn1.written).toBe(true);
        expect(warn1.capChanged).toBe(true);
        expect(warn1.budget.currentCap).toBe(2);

        // 4. Steady-state warn poll -> no write
        const warn2 = await syncBudgetForPoll('warn', t0 + 6000, budgetPath);
        expect(warn2.written).toBe(false);
        expect(warn2.capChanged).toBe(false);

        // 5. Risk returns to ok (starts hysteresis timer) -> okSinceAt mutates, writes once
        const okStart = await syncBudgetForPoll('ok', t0 + 8000, budgetPath);
        expect(okStart.written).toBe(true);
        expect(okStart.capChanged).toBe(false);
        expect(okStart.budget.currentCap).toBe(2);

        // 6. Mid-hysteresis ok poll -> no write
        const okMid = await syncBudgetForPoll('ok', t0 + 20_000, budgetPath);
        expect(okMid.written).toBe(false);
        expect(okMid.capChanged).toBe(false);

        // 7. Post-hysteresis ok poll -> restores base cap 4, writes once
        const okRestored = await syncBudgetForPoll('ok', t0 + 70_000, budgetPath);
        expect(okRestored.written).toBe(true);
        expect(okRestored.capChanged).toBe(true);
        expect(okRestored.budget.currentCap).toBe(4);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('writes budget.json when an active lease expires', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'guardian-budget-exp-'));
      const budgetPath = join(dir, 'budget.json');
      try {
        const base = emptyBudget();
        base.okSinceAt = new Date(1_700_000_000_000).toISOString();
        base.leases.push({
          id: '11111111-2222-3333-4444-555555555555',
          slots: 1,
          reason: 'short-job',
          grantedAt: new Date(1_700_000_000_000).toISOString(),
          expiresAt: new Date(1_700_000_005_000).toISOString(),
        });
        await writeBudget(base, budgetPath);

        // Before expiry: no write
        const before = await syncBudgetForPoll('ok', 1_700_000_002_000, budgetPath);
        expect(before.written).toBe(false);
        expect(before.expired).toEqual([]);

        // After expiry: lease expired and persisted
        const after = await syncBudgetForPoll('ok', 1_700_000_010_000, budgetPath);
        expect(after.written).toBe(true);
        expect(after.expired).toHaveLength(1);
        expect(after.expired[0].id).toBe('11111111-2222-3333-4444-555555555555');

        const persisted = await readBudget(budgetPath);
        expect(persisted?.leases).toHaveLength(0);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe('workflow concurrency & fail-closed guards', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

    it('scopes ci.yml cancel-in-progress to pull_request and preserves fail-closed build aggregator', async () => {
      const ciYml = await readFile(join(repoRoot, '.github/workflows/ci.yml'), 'utf-8');
      expect(ciYml).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
      expect(ciYml).not.toMatch(/cancel-in-progress:\s*true/);
      expect(ciYml).toContain('if: ${{ always() && !cancelled() }}');
    });

    it('scopes pages.yml cancel-in-progress to pull_request so main deploys are never cancelled', async () => {
      const pagesYml = await readFile(join(repoRoot, '.github/workflows/pages.yml'), 'utf-8');
      expect(pagesYml).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
      expect(pagesYml).not.toMatch(/cancel-in-progress:\s*true/);
    });
  });
});
