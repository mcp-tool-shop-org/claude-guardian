import { describe, it, expect, afterEach } from 'vitest';
import fc from 'fast-check';
import { mkdtemp, writeFile, readFile, rm } from 'fs/promises';
import { join, resolve, sep } from 'path';
import { homedir, tmpdir } from 'os';
import { validateOutputPath } from '../src/doctor.js';
import { Budget } from '../src/budget.js';
import { emptyBudget } from '../src/budget-store.js';
import { BUDGET_THRESHOLDS, THRESHOLDS } from '../src/defaults.js';
import { assessHangRisk, recommendActions, type ClaudeProcess, type RiskLevel } from '../src/process-monitor.js';
import { computeAttention } from '../src/state.js';
import { generateRecoveryPlan, formatRecoveryPlan } from '../src/recovery-plan.js';
import { classifyProject, extractPort } from '../src/project-classify.js';
import { tailFile, trimFileToLines } from '../src/fs-utils.js';

describe('guardian property-based fuzz suite', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  describe('doctor validateOutputPath confinement', () => {
    const safeSegment = fc.stringMatching(/^[a-zA-Z0-9._-]{1,24}$/).filter(
      (s) => s !== '.' && s !== '..',
    );

    it('accepts arbitrary non-escaping subpaths inside homedir', () => {
      const home = resolve(homedir());
      fc.assert(
        fc.property(fc.array(safeSegment, { minLength: 1, maxLength: 4 }), (segments) => {
          const candidate = join(home, ...segments);
          const validated = validateOutputPath(candidate);
          expect(validated.startsWith(home + sep)).toBe(true);
        }),
        { numRuns: 100 },
      );
    });

    it('rejects prefix-sibling escapes, exact homedir, traversal, and blank paths', () => {
      const home = resolve(homedir());
      fc.assert(
        fc.property(
          safeSegment,
          fc.constantFrom('-evil', '_backup', '.outside', '2'),
          (file, suffix) => {
            const siblingPath = join(`${home}${suffix}`, file);
            expect(() => validateOutputPath(siblingPath)).toThrow('must be within the user home directory');
          },
        ),
        { numRuns: 100 },
      );

      fc.assert(
        fc.property(fc.constantFrom('', '   ', '\t\n', home, join(home, '..')), (badPath) => {
          expect(() => validateOutputPath(badPath)).toThrow('must be within the user home directory');
        }),
        { numRuns: 20 },
      );
    });
  });

  describe('Budget invariants and malformed inputs', () => {
    const riskArb = fc.constantFrom<RiskLevel>('ok', 'warn', 'critical');

    it('maintains slot and hysteresis invariants across arbitrary operations', () => {
      const opArb = fc.oneof(
        fc.record({
          kind: fc.constant('acquire' as const),
          slots: fc.oneof(
            fc.integer({ min: -5, max: 10 }),
            fc.double({ noDefaultInfinity: false }),
          ),
          ttl: fc.oneof(
            fc.integer({ min: -10, max: 3600 }),
            fc.double({ noDefaultInfinity: false }),
          ),
          reason: fc.string({ maxLength: 40 }),
        }),
        fc.record({
          kind: fc.constant('release' as const),
          index: fc.integer({ min: 0, max: 10 }),
          unknownId: fc.string({ maxLength: 20 }),
        }),
        fc.record({
          kind: fc.constant('adjust' as const),
          risk: riskArb,
          deltaMs: fc.integer({ min: -120_000, max: 120_000 }),
        }),
        fc.record({
          kind: fc.constant('expire' as const),
          deltaMs: fc.integer({ min: -120_000, max: 120_000 }),
        }),
      );

      fc.assert(
        fc.property(fc.array(opArb, { minLength: 1, maxLength: 30 }), (ops) => {
          const budget = new Budget(emptyBudget());
          let clock = Date.now();
          const grantedIds: string[] = [];

          for (const op of ops) {
            if (op.kind === 'acquire') {
              const res = budget.acquire(op.slots, op.ttl, op.reason);
              const validSlots = Number.isSafeInteger(op.slots) && op.slots > 0;
              const validTtl = Number.isFinite(op.ttl) && op.ttl > 0;
              if (!validSlots || !validTtl) {
                expect(res.granted).toBe(false);
                expect(res.lease).toBeNull();
              }
              if (res.granted && res.lease) {
                grantedIds.push(res.lease.id);
              }
            } else if (op.kind === 'release') {
              const target = grantedIds[op.index] ?? op.unknownId;
              budget.release(target);
            } else if (op.kind === 'adjust') {
              clock += op.deltaMs;
              budget.adjustCap(op.risk, clock);
            } else {
              clock += op.deltaMs;
              budget.expireLeases(clock);
            }

            const summary = budget.summarize(clock);
            expect(Number.isFinite(summary.slotsInUse)).toBe(true);
            expect(Number.isFinite(summary.slotsAvailable)).toBe(true);
            expect(summary.slotsInUse).toBeGreaterThanOrEqual(0);
            expect(summary.slotsAvailable).toBe(Math.max(0, summary.currentCap - summary.slotsInUse));
            expect(summary.hysteresisRemainingSeconds).toBeGreaterThanOrEqual(0);
            expect(summary.hysteresisRemainingSeconds).toBeLessThanOrEqual(BUDGET_THRESHOLDS.hysteresisSeconds);
          }
        }),
        { numRuns: 100 },
      );
    });
  });

  describe('hang risk, recovery plan, and attention state machine', () => {
    const procArb: fc.Arbitrary<ClaudeProcess> = fc.record({
      pid: fc.integer({ min: 1, max: 999999 }),
      name: fc.string({ minLength: 1, maxLength: 20 }),
      cpuPercent: fc.double({ min: 0, max: 200, noNaN: true }),
      memoryMB: fc.double({ min: 0, max: 32768, noNaN: true }),
      uptimeSeconds: fc.integer({ min: 0, max: 86400 }),
    });

    it('always produces bounded outputs and consistent recovery/attention plans', () => {
      fc.assert(
        fc.property(
          fc.array(procArb, { maxLength: 5 }),
          fc.integer({ min: -1, max: 5000 }),
          fc.boolean(),
          fc.oneof(fc.double({ min: -10, max: 500 }), fc.constant(Number.NaN)),
          fc.oneof(fc.integer({ min: -100, max: 2000 }), fc.constant(Number.NaN)),
          fc.oneof(fc.integer({ min: -100, max: 2000 }), fc.constant(Number.NaN)),
          fc.oneof(fc.integer({ min: -100, max: 2000 }), fc.constant(Number.NaN)),
          (processes, logAge, cpuActive, diskFreeGB, hangThreshold, processAge, compositeQuiet) => {
            const activity = {
              logLastModifiedSecondsAgo: logAge,
              cpuActive,
              sources: cpuActive ? ['cpu'] : [],
            };
            const risk = assessHangRisk(
              processes,
              activity,
              diskFreeGB,
              hangThreshold,
              processAge,
              compositeQuiet,
            );

            expect(risk.graceRemainingSeconds).toBeGreaterThanOrEqual(0);
            expect(risk.graceRemainingSeconds).toBeLessThanOrEqual(THRESHOLDS.graceWindowSeconds);
            expect(risk.noActivitySeconds).toBeGreaterThanOrEqual(0);
            expect(risk.cpuLowSeconds).toBeGreaterThanOrEqual(0);
            expect(Number.isFinite(risk.graceRemainingSeconds)).toBe(true);

            const actions = recommendActions(risk);
            expect(Array.isArray(actions)).toBe(true);

            const attention = computeAttention(risk, null, null);
            const plan = generateRecoveryPlan({
              updatedAt: new Date().toISOString(),
              daemonRunning: true,
              daemonPid: 1,
              claudeProcesses: processes,
              activity,
              hangRisk: risk,
              recommendedActions: actions,
              diskFreeGB: Number.isFinite(diskFreeGB) ? diskFreeGB : -1,
              claudeLogSizeMB: 0,
              activeIncident: null,
              processAgeSeconds: Number.isFinite(processAge) ? Math.max(0, processAge) : 0,
              compositeQuietSeconds: risk.noActivitySeconds,
              budgetSummary: null,
              attention,
              daemonStartedAt: null,
              pollCount: 1,
            });

            expect(['healthy', 'action_needed', 'urgent']).toContain(plan.status);
            expect(plan.steps.length).toBeGreaterThan(0);
            plan.steps.forEach((step, idx) => {
              expect(step.order).toBe(idx + 1);
            });
            expect(formatRecoveryPlan(plan)).toContain(plan.status.toUpperCase());
          },
        ),
        { numRuns: 100 },
      );
    });
  });

  describe('project classification and port extraction', () => {
    it('extractPort only returns valid TCP ports and ignores partial flag names', () => {
      fc.assert(
        fc.property(fc.integer({ min: 1, max: 65535 }), fc.constantFrom('--port ', '-p ', '--port=', '-p=', 'PORT='), (port, prefix) => {
          expect(extractPort(`${prefix}${port}`)).toBe(port);
        }),
        { numRuns: 100 },
      );

      fc.assert(
        fc.property(fc.integer({ min: 1, max: 65535 }), (port) => {
          expect(extractPort(`mytool --skip-p ${port}`)).toBeUndefined();
          expect(extractPort(`MY_PORT=${port} node app.js`)).toBeUndefined();
        }),
        { numRuns: 50 },
      );

      fc.assert(
        fc.property(fc.string({ maxLength: 120 }), (arbitrary) => {
          const parsed = extractPort(arbitrary);
          if (parsed !== undefined) {
            expect(Number.isInteger(parsed)).toBe(true);
            expect(parsed).toBeGreaterThan(0);
            expect(parsed).toBeLessThan(65536);
          }
        }),
        { numRuns: 100 },
      );
    });

    it('classifyProject handles malformed package.json structures without throwing', async () => {
      const payloadArb = fc.oneof(
        fc.constant('null'),
        fc.constant('[]'),
        fc.constant('{invalid json'),
        fc.record({
          scripts: fc.oneof(
            fc.constant(null),
            fc.integer(),
            fc.record({ dev: fc.oneof(fc.integer(), fc.array(fc.string()), fc.string({ maxLength: 40 })) }),
          ),
          dependencies: fc.oneof(fc.constant(null), fc.string(), fc.dictionary(fc.string(), fc.string())),
        }).map((obj) => JSON.stringify(obj)),
      );

      await fc.assert(
        fc.asyncProperty(payloadArb, async (rawPkg) => {
          const dir = await makeTempDir('guardian-fuzz-cls-');
          try {
            await writeFile(join(dir, 'package.json'), rawPkg, 'utf-8');
            const res = await classifyProject(dir);
            expect(['web-node', 'web-python', 'web-static', 'desktop', 'cli', 'unknown']).toContain(res.kind);
            expect(typeof res.isWeb).toBe('boolean');
          } finally {
            await rm(dir, { recursive: true, force: true });
          }
        }),
        { numRuns: 30 },
      );
    });
  });

  describe('log tailFile and trimFileToLines properties', () => {
    it('tailFile and trimFileToLines honor line bounds including <= 0 and NaN', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.stringMatching(/^[a-z0-9 _-]{1,20}$/), { minLength: 1, maxLength: 15 }),
          fc.oneof(fc.integer({ min: -5, max: 20 }), fc.constant(Number.NaN)),
          async (lines, keep) => {
            const dir = await makeTempDir('guardian-fuzz-fs-');
            try {
              const filePath = join(dir, 'sample.log');
              await writeFile(filePath, lines.join('\n'), 'utf-8');

              const tailed = await tailFile(filePath, keep);
              if (!Number.isFinite(keep) || keep <= 0) {
                expect(tailed).toBe('');
              } else {
                const expected = lines.slice(-Math.floor(keep)).join('\n');
                expect(tailed).toBe(expected);
              }

              const newBytes = await trimFileToLines(filePath, keep);
              const after = await readFile(filePath, 'utf-8');
              expect(newBytes).toBe(Buffer.byteLength(after, 'utf-8'));
              if (!Number.isFinite(keep) || keep <= 0) {
                expect(after).toBe('');
              } else {
                expect(after).toBe(lines.slice(-Math.floor(keep)).join('\n'));
              }
            } finally {
              await rm(dir, { recursive: true, force: true });
            }
          },
        ),
        { numRuns: 30 },
      );
    });
  });
});
