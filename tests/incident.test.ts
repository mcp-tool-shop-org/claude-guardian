import { describe, it, expect, beforeEach } from 'vitest';
import { IncidentTracker, buildIncidentSignature } from '../src/incident.js';
import { THRESHOLDS } from '../src/defaults.js';

describe('IncidentTracker', () => {
  let tracker: IncidentTracker;

  beforeEach(() => {
    tracker = new IncidentTracker();
  });

  describe('lifecycle: open → escalate → close', () => {
    it('starts with no active incident', () => {
      expect(tracker.getActive()).toBeNull();
    });

    it('opens an incident on warn', async () => {
      const incident = await tracker.update('warn', 'No activity for 400s');
      expect(incident).not.toBeNull();
      expect(incident!.peakLevel).toBe('warn');
      expect(incident!.closedAt).toBeNull();
      expect(incident!.bundleCaptured).toBe(false);
    });

    it('escalates to critical on existing incident', async () => {
      await tracker.update('warn', 'No activity for 400s');
      const escalated = await tracker.update('critical', 'No activity for 950s');
      expect(escalated).not.toBeNull();
      expect(escalated!.peakLevel).toBe('critical');
      // Same incident — id should match
      const active = tracker.getActive();
      expect(active).not.toBeNull();
      expect(active!.id).toBe(escalated!.id);
    });

    it('closes incident when risk returns to ok', async () => {
      await tracker.update('warn', 'No activity for 400s');
      const active = tracker.getActive();
      expect(active).not.toBeNull();

      const closed = await tracker.update('ok', '');
      expect(closed).not.toBeNull();
      expect(closed!.closedAt).not.toBeNull();

      // Now no active incident
      expect(tracker.getActive()).toBeNull();
    });

    it('returns null for ok when no incident exists', async () => {
      const result = await tracker.update('ok', '');
      expect(result).toBeNull();
    });

    it('updates reason on existing incident', async () => {
      await tracker.update('warn', 'initial reason');
      await tracker.update('warn', 'updated reason');
      const active = tracker.getActive();
      expect(active!.reason).toBe('updated reason');
    });
  });

  describe('bundle deduplication', () => {
    it('shouldCaptureBundle returns false with no active incident', () => {
      expect(tracker.shouldCaptureBundle([1000])).toBe(false);
    });

    it('shouldCaptureBundle returns false for warn-level incident', async () => {
      await tracker.update('warn', 'test');
      expect(tracker.shouldCaptureBundle([1000])).toBe(false);
    });

    it('shouldCaptureBundle returns true once for critical incident', async () => {
      await tracker.update('warn', 'test');
      await tracker.update('critical', 'escalated');

      // First call → true
      expect(tracker.shouldCaptureBundle([1000])).toBe(true);

      // Mark captured
      tracker.markBundleCaptured('/path/to/bundle.zip', [1000]);

      // Second call → false (already captured)
      expect(tracker.shouldCaptureBundle([1000])).toBe(false);
    });

    it('marks bundle path on incident after capture', async () => {
      await tracker.update('warn', 'test');
      await tracker.update('critical', 'escalated');
      tracker.markBundleCaptured('/path/bundle.zip', [1000]);

      const active = tracker.getActive();
      expect(active!.bundleCaptured).toBe(true);
      expect(active!.bundlePath).toBe('/path/bundle.zip');
    });

    it('per-PID rate limiting prevents rapid re-bundles', async () => {
      // First incident
      await tracker.update('warn', 'first');
      await tracker.update('critical', 'first-critical');
      tracker.markBundleCaptured('/bundle1.zip', [1000]);

      // Close and open a new incident
      await tracker.update('ok', '');
      await tracker.update('warn', 'second');
      await tracker.update('critical', 'second-critical');

      // Same PID within cooldown → blocked
      expect(tracker.shouldCaptureBundle([1000])).toBe(false);
    });

    it('different PIDs are not rate-limited by each other', async () => {
      await tracker.update('warn', 'first');
      await tracker.update('critical', 'first-critical');
      tracker.markBundleCaptured('/bundle1.zip', [1000]);

      // Close and open a new incident
      await tracker.update('ok', '');
      await tracker.update('warn', 'second');
      await tracker.update('critical', 'second-critical');

      // Different PID → allowed
      expect(tracker.shouldCaptureBundle([2000])).toBe(true);
    });

    it('deduplicates identical critical incidents when no PIDs are present within cooldown', async () => {
      const t0 = 1_750_000_000_000;
      await tracker.update('critical', 'Disk free: 1GB');
      expect(tracker.shouldCaptureBundle([], t0)).toBe(true);
      tracker.markBundleCaptured('/bundle-disk-1.zip', [], t0);

      // Close and reopen identical incident within cooldown
      await tracker.update('ok', '');
      await tracker.update('critical', '  disk free: 1gb  ');
      expect(tracker.shouldCaptureBundle([], t0 + 10_000)).toBe(false);

      // Once cooldown expires, bundle capture is allowed again
      const afterCooldown = t0 + THRESHOLDS.bundleCooldownSeconds * 1000 + 1;
      expect(tracker.shouldCaptureBundle([], afterCooldown)).toBe(true);
    });

    it('allows distinct incident reasons when PIDs are empty', async () => {
      const t0 = 1_750_000_000_000;
      await tracker.update('critical', 'Disk free: 1GB');
      tracker.markBundleCaptured('/bundle-disk.zip', [], t0);

      await tracker.update('ok', '');
      await tracker.update('critical', 'Memory critical');
      expect(tracker.shouldCaptureBundle([], t0 + 1000)).toBe(true);
    });

    it('buildIncidentSignature normalizes reason and sorts/deduplicates PIDs', () => {
      expect(buildIncidentSignature('  Hang Detected  ', [300, 100, 300, -1, 0])).toBe('hang detected|100,300');
      expect(buildIncidentSignature('Hang detected', [100, 300])).toBe('hang detected|100,300');
    });
  });

  describe('getActive returns a copy', () => {
    it('mutations on returned object do not affect internal state', async () => {
      await tracker.update('warn', 'test');
      const copy = tracker.getActive()!;
      copy.reason = 'MUTATED';

      const fresh = tracker.getActive()!;
      expect(fresh.reason).toBe('test');
    });
  });
});
