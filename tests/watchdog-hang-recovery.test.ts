import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChildProcess } from 'child_process';
import { Watchdog } from '../src/watchdog.js';
import { DEFAULT_CONFIG, THRESHOLDS } from '../src/defaults.js';
import { generateBundle } from '../src/doctor.js';
import { killTree } from '../src/kill-tree.js';

// Bundle capture and the journal write touch the user's ~/.claude; neither is
// under test here, and real bundle generation would be far slower than these
// deterministic timing assertions can tolerate.
vi.mock('../src/doctor.js', () => ({ generateBundle: vi.fn(async () => ({ zipPath: 'mock-bundle.zip', summary: {} })) }));
vi.mock('../src/fs-utils.js', async (importActual) => ({
  ...(await importActual<typeof import('../src/fs-utils.js')>()),
  writeJournalEntry: vi.fn(async () => {}),
}));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A process that sits idle (no stdout/stderr activity) long enough to look
// hung, but short enough that a leaked instance doesn't linger past the test
// run. Cleaned up via watchdog.stop() -> killTree() in afterEach regardless.
const IDLE_ARGS = ['-e', '"setTimeout(() => {}, 20000)"'];

type EventLog = Array<{ type: string; detail: string }>;

let dogs: Watchdog[] = [];

function makeWatchdog(config = DEFAULT_CONFIG): { wd: Watchdog; events: EventLog; priv: PrivateWatchdog } {
  const events: EventLog = [];
  const wd = new Watchdog('node', IDLE_ARGS, config, (type, detail) => events.push({ type, detail }));
  dogs.push(wd);
  const priv = wd as unknown as PrivateWatchdog;
  return { wd, events, priv };
}

interface PrivateWatchdog {
  spawnChild(): void;
  pollCheck(): Promise<void>;
  child: ChildProcess | null;
  state: { restartCount: number; childPid: number | null };
  recovering: boolean;
}

beforeEach(() => {
  vi.mocked(generateBundle).mockReset();
  vi.mocked(generateBundle).mockImplementation(async () => ({ zipPath: 'mock-bundle.zip', summary: {} }) as never);
});

afterEach(async () => {
  const hadDogs = dogs.length > 0;
  for (const d of dogs) d.stop();
  dogs = [];
  if (hadDogs) await sleep(1_000); // let taskkill finish before the process exits for real
});

describe('hang recovery does not overlap itself', () => {
  it('produces exactly one hang-detected and one restart even when several ticks land while the bundle is still capturing', async () => {
    const { priv, events } = makeWatchdog({ ...DEFAULT_CONFIG, hangNoActivitySeconds: 0, autoRestart: true });
    priv.spawnChild();
    const firstChildPid = priv.state.childPid;

    let resolveBundle: () => void = () => {};
    const pending = new Promise<void>((r) => {
      resolveBundle = r;
    });
    vi.mocked(generateBundle).mockImplementationOnce(async () => {
      await pending;
      return { zipPath: 'mock-bundle.zip', summary: {} } as never;
    });

    await sleep(50); // push lastActivityTime safely past the zero threshold

    // Simulate three watchdogPollMs ticks landing while the first recovery's
    // bundle capture is still in flight (overlapping setInterval callbacks).
    const tick1 = priv.pollCheck();
    const tick2 = priv.pollCheck();
    const tick3 = priv.pollCheck();

    // The guard must have engaged synchronously: later ticks return before
    // ever awaiting captureBundle, so there is still just one in-flight call.
    expect(priv.recovering).toBe(true);

    resolveBundle();
    await Promise.all([tick1, tick2, tick3]);

    expect(events.filter((e) => e.type === 'hang-detected')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'restarting')).toHaveLength(1);
    expect(priv.state.restartCount).toBe(1);
    expect(priv.state.childPid).not.toBe(firstChildPid);
    expect(priv.recovering).toBe(false);
  }, 10_000);
});

describe('hang recovery kills are not reported as crashes', () => {
  it('emits zero crash-detected events for the child it intentionally kills', async () => {
    const { priv, events } = makeWatchdog({ ...DEFAULT_CONFIG, hangNoActivitySeconds: 0, autoRestart: true });
    priv.spawnChild();

    await sleep(50);
    await priv.pollCheck();

    // Give the killed (old) child's real 'exit' event time to arrive —
    // on Windows this runs through taskkill /T /F asynchronously.
    await sleep(1_500);

    expect(events.some((e) => e.type === 'hang-detected')).toBe(true);
    expect(events.some((e) => e.type === 'restarting')).toBe(true);
    expect(events.filter((e) => e.type === 'crash-detected')).toHaveLength(0);
    // Only the hang bundle should have been captured — no second, bogus
    // crash bundle on top of it.
    expect(events.filter((e) => e.type === 'bundle-created' && e.detail.includes('reason: hang'))).toHaveLength(1);
    expect(events.filter((e) => e.type === 'bundle-created' && e.detail.includes('reason: crash'))).toHaveLength(0);
  }, 10_000);
});

describe('hang restarts respect maxRestarts', () => {
  it('emits max-restarts and stops once restartCount reaches the threshold, without restarting again', async () => {
    const { wd, priv, events } = makeWatchdog({ ...DEFAULT_CONFIG, hangNoActivitySeconds: 0, autoRestart: true });
    priv.spawnChild();
    priv.state.restartCount = THRESHOLDS.maxRestarts; // already exhausted

    await sleep(50);
    await priv.pollCheck();
    await sleep(500); // let the stop()-triggered kill settle

    expect(events.some((e) => e.type === 'hang-detected')).toBe(true);
    expect(events.filter((e) => e.type === 'restarting')).toHaveLength(0);
    expect(events.filter((e) => e.type === 'max-restarts')).toHaveLength(1);
    expect(events.some((e) => e.type === 'stopped')).toBe(true);
    expect(priv.state.restartCount).toBe(THRESHOLDS.maxRestarts); // unchanged, no further restart attempted

    // stop() already ran; keep afterEach's second stop() a harmless no-op.
    void wd;
  }, 10_000);
});

describe('genuine crashes are unaffected by hang-recovery bookkeeping', () => {
  it('still reports crash-detected for a newly-respawned child, even after an earlier hang recovery marked the old one as intentional', async () => {
    const { priv, events } = makeWatchdog({ ...DEFAULT_CONFIG, hangNoActivitySeconds: 0, autoRestart: true });
    priv.spawnChild();

    // Round 1: a normal hang recovery — old child killed intentionally, new one spawned.
    await sleep(50);
    await priv.pollCheck();
    await sleep(1_500); // let the old child's exit (via taskkill) land

    expect(events.filter((e) => e.type === 'crash-detected')).toHaveLength(0);
    const respawned = priv.child;
    expect(respawned).not.toBeNull();

    // Round 2: the *new* child crashes for real — the test kills it directly
    // (not through the watchdog), so it is never added to intentionalKills.
    if (respawned) killTree(respawned, 'SIGKILL');
    await sleep(1_500);

    expect(events.filter((e) => e.type === 'crash-detected')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'bundle-created' && e.detail.includes('reason: crash'))).toHaveLength(1);
  }, 10_000);
});
