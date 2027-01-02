import { appendFile, mkdir } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { getGuardianDataPath, THRESHOLDS } from './defaults.js';
import { readJsonlTail } from './fs-utils.js';
import type { RiskLevel } from './process-monitor.js';

/** An active or closed incident. */
export interface Incident {
  id: string;
  startedAt: string;
  closedAt: string | null;
  reason: string;
  peakLevel: RiskLevel;
  bundleCaptured: boolean;
  bundlePath: string | null;
}

/** Build a stable signature for deduplicating identical incident diagnostic bundles. */
export function buildIncidentSignature(reason: string, pids: number[]): string {
  const normalizedReason = reason.trim().toLowerCase();
  const normalizedPids = [...new Set(pids.filter(p => Number.isInteger(p) && p > 0))]
    .sort((a, b) => a - b)
    .join(',');
  return `${normalizedReason}|${normalizedPids}`;
}

/** Mutable incident tracker — one per daemon. */
export class IncidentTracker {
  private active: Incident | null = null;
  /** Per-PID bundle timestamps for rate limiting. */
  private lastBundleAtByPid: Map<number, number> = new Map();
  /** Per-signature bundle timestamps to avoid repeating identical bundles (including empty-PID incidents). */
  private lastBundleAtBySignature: Map<string, number> = new Map();

  /** Get the current active incident (or null). */
  getActive(): Incident | null {
    return this.active ? { ...this.active } : null;
  }

  /**
   * Update the tracker with the current risk level.
   * Returns the incident if one is active (may be newly opened or existing).
   */
  async update(level: RiskLevel, reason: string): Promise<Incident | null> {
    if (level === 'ok') {
      // Close any active incident
      if (this.active) {
        this.active.closedAt = new Date().toISOString();
        const closed = { ...this.active };
        this.active = null;
        await appendIncidentLog(closed);
        return closed;
      }
      return null;
    }

    if (level === 'warn' || level === 'critical') {
      if (!this.active) {
        // Open new incident
        this.active = {
          id: randomUUID(),
          startedAt: new Date().toISOString(),
          closedAt: null,
          reason,
          peakLevel: level,
          bundleCaptured: false,
          bundlePath: null,
        };
      } else {
        // Escalate existing
        if (level === 'critical' && this.active.peakLevel !== 'critical') {
          this.active.peakLevel = 'critical';
        }
        // Update reason to latest
        this.active.reason = reason;
      }
      return { ...this.active };
    }

    return this.active ? { ...this.active } : null;
  }

  /**
   * Check if we should capture a bundle for the current incident.
   * Returns true only once per incident, with per-PID and per-signature rate limiting.
   */
  shouldCaptureBundle(pids: number[], now: number = Date.now()): boolean {
    if (!this.active) return false;
    if (this.active.peakLevel !== 'critical') return false;
    if (this.active.bundleCaptured) return false;

    const cooldown = THRESHOLDS.bundleCooldownSeconds * 1000;

    // Per-PID rate limit
    for (const pid of pids) {
      const last = this.lastBundleAtByPid.get(pid) ?? 0;
      if (now - last < cooldown) {
        return false; // Still in cooldown for this PID
      }
    }

    // Signature rate limit (dedups identical recurring incidents, including pids=[])
    const signature = buildIncidentSignature(this.active.reason, pids);
    const lastBySig = this.lastBundleAtBySignature.get(signature) ?? 0;
    if (now - lastBySig < cooldown) {
      return false;
    }

    return true;
  }

  /** Mark the current incident's bundle as captured. */
  markBundleCaptured(bundlePath: string, pids: number[], now: number = Date.now()): void {
    if (this.active) {
      this.active.bundleCaptured = true;
      this.active.bundlePath = bundlePath;
      const signature = buildIncidentSignature(this.active.reason, pids);
      this.lastBundleAtBySignature.set(signature, now);
    }
    for (const pid of pids) {
      this.lastBundleAtByPid.set(pid, now);
    }
  }
}

/** Append an incident record to incidents.jsonl. */
async function appendIncidentLog(incident: Incident): Promise<void> {
  const dataDir = getGuardianDataPath();
  if (!existsSync(dataDir)) {
    await mkdir(dataDir, { recursive: true });
  }
  const logPath = join(dataDir, 'incidents.jsonl');
  const line = JSON.stringify(incident) + '\n';
  await appendFile(logPath, line, 'utf-8');
}

/** Read incident history. Tolerates corrupt lines. */
export async function readIncidentLog(lastN?: number): Promise<Incident[]> {
  const logPath = join(getGuardianDataPath(), 'incidents.jsonl');
  return readJsonlTail<Incident>(logPath, lastN);
}
