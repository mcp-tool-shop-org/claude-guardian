import { randomUUID } from 'crypto';
import { BUDGET_THRESHOLDS } from './defaults.js';
import type { RiskLevel } from './process-monitor.js';
import type { BudgetData, BudgetLease } from './budget-store.js';

/** Result of an acquire attempt. */
export interface AcquireResult {
  granted: boolean;
  lease: BudgetLease | null;
  reason: string;
  currentCap: number;
  slotsInUse: number;
  slotsAvailable: number;
}

/** Summary for display in status/banner. */
export interface BudgetSummary {
  currentCap: number;
  baseCap: number;
  slotsInUse: number;
  slotsAvailable: number;
  activeLeases: number;
  capSetByRisk: RiskLevel | null;
  okSinceAt: string | null;
  hysteresisRemainingSeconds: number;
}

function cloneBudgetData(data: BudgetData): BudgetData {
  return {
    currentCap: data.currentCap,
    baseCap: data.baseCap,
    leases: data.leases.map(l => ({ ...l })),
    capSetByRisk: data.capSetByRisk,
    capChangedAt: data.capChangedAt,
    okSinceAt: data.okSinceAt,
  };
}

/** Return true if two BudgetData snapshots have identical persisted state. */
export function budgetDataEqual(a: BudgetData, b: BudgetData): boolean {
  if (
    a.currentCap !== b.currentCap ||
    a.baseCap !== b.baseCap ||
    a.capSetByRisk !== b.capSetByRisk ||
    a.capChangedAt !== b.capChangedAt ||
    a.okSinceAt !== b.okSinceAt ||
    a.leases.length !== b.leases.length
  ) {
    return false;
  }
  for (let i = 0; i < a.leases.length; i++) {
    const la = a.leases[i];
    const lb = b.leases[i];
    if (
      la.id !== lb.id ||
      la.slots !== lb.slots ||
      la.reason !== lb.reason ||
      la.grantedAt !== lb.grantedAt ||
      la.expiresAt !== lb.expiresAt
    ) {
      return false;
    }
  }
  return true;
}

/** Budget controller — manages cap transitions, leases, TTL expiry. */
export class Budget {
  private data: BudgetData;

  constructor(data: BudgetData) {
    // Copy to avoid external mutation without JSON round-trip overhead
    this.data = cloneBudgetData(data);
  }

  /** Current effective cap. */
  get currentCap(): number {
    return this.data.currentCap;
  }

  /** Slots currently held by active leases. */
  get slotsInUse(): number {
    return this.data.leases.reduce((sum, l) => sum + l.slots, 0);
  }

  /** Slots available for new leases. */
  get slotsAvailable(): number {
    return Math.max(0, this.data.currentCap - this.slotsInUse);
  }

  /**
   * Adjust cap based on current risk level. Returns true if cap changed.
   *
   * Rules:
   *   - ok: restore to baseCap after hysteresisSeconds sustained ok
   *   - warn: cap = warnCap (2)
   *   - critical: cap = criticalCap (1)
   */
  adjustCap(riskLevel: RiskLevel, now: number = Date.now()): boolean {
    const safeNow = Number.isFinite(now) ? now : Date.now();
    const oldCap = this.data.currentCap;

    if (riskLevel === 'critical') {
      this.data.currentCap = BUDGET_THRESHOLDS.criticalCap;
      this.data.okSinceAt = null;
      this.data.capSetByRisk = 'critical';
    } else if (riskLevel === 'warn') {
      this.data.currentCap = BUDGET_THRESHOLDS.warnCap;
      this.data.okSinceAt = null;
      this.data.capSetByRisk = 'warn';
    } else {
      // ok — start or continue hysteresis timer (reset if missing, invalid, or future-skewed)
      if (this.data.okSinceAt === null) {
        this.data.okSinceAt = new Date(safeNow).toISOString();
      } else {
        const parsedOkSince = new Date(this.data.okSinceAt).getTime();
        if (!Number.isFinite(parsedOkSince) || safeNow < parsedOkSince) {
          this.data.okSinceAt = new Date(safeNow).toISOString();
        }
      }

      const okDuration = Math.max(0, (safeNow - new Date(this.data.okSinceAt).getTime()) / 1000);
      if (okDuration >= BUDGET_THRESHOLDS.hysteresisSeconds) {
        this.data.currentCap = this.data.baseCap;
        this.data.capSetByRisk = null;
      }
      // Otherwise cap stays where it is until hysteresis expires
    }

    if (this.data.currentCap !== oldCap) {
      this.data.capChangedAt = new Date(safeNow).toISOString();
      return true;
    }
    return false;
  }

  /** Acquire N slots with a TTL. */
  acquire(n: number, ttlSeconds: number, reason: string): AcquireResult {
    const base = {
      currentCap: this.data.currentCap,
      slotsInUse: this.slotsInUse,
      slotsAvailable: this.slotsAvailable,
    };

    if (!Number.isSafeInteger(n) || n <= 0) {
      return { granted: false, lease: null, reason: 'Slots must be > 0', ...base };
    }

    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
      return { granted: false, lease: null, reason: 'TTL must be > 0', ...base };
    }

    if (n > this.slotsAvailable) {
      return {
        granted: false,
        lease: null,
        reason: `Requested ${n} slots but only ${this.slotsAvailable} available (cap=${this.data.currentCap}, in-use=${this.slotsInUse})`,
        ...base,
      };
    }

    const now = new Date();
    const expiresMs = now.getTime() + ttlSeconds * 1000;
    const MAX_DATE_MS = 8_640_000_000_000_000;
    if (!Number.isFinite(expiresMs) || expiresMs > MAX_DATE_MS) {
      return { granted: false, lease: null, reason: 'TTL exceeds maximum valid timestamp', ...base };
    }

    const lease: BudgetLease = {
      id: randomUUID(),
      slots: n,
      reason,
      grantedAt: now.toISOString(),
      expiresAt: new Date(expiresMs).toISOString(),
    };

    this.data.leases.push(lease);

    return {
      granted: true,
      lease: { ...lease },
      reason: 'Granted',
      currentCap: this.data.currentCap,
      slotsInUse: this.slotsInUse,
      slotsAvailable: this.slotsAvailable,
    };
  }

  /** Release a lease by ID. Returns true if found and released. */
  release(id: string): boolean {
    const idx = this.data.leases.findIndex(l => l.id === id);
    if (idx === -1) return false;
    this.data.leases.splice(idx, 1);
    return true;
  }

  /** Expire any leases past their TTL. Returns expired lease details. */
  expireLeases(now: number = Date.now()): BudgetLease[] {
    const safeNow = Number.isFinite(now) ? now : Date.now();
    const isExpired = (l: BudgetLease): boolean => {
      const exp = new Date(l.expiresAt).getTime();
      return !Number.isFinite(exp) || exp <= safeNow;
    };
    const expired = this.data.leases.filter(isExpired);
    this.data.leases = this.data.leases.filter(l => !isExpired(l));
    return expired;
  }

  /** Summary for display. */
  summarize(now: number = Date.now()): BudgetSummary {
    const safeNow = Number.isFinite(now) ? now : Date.now();
    let hysteresisRemaining = 0;
    if (this.data.okSinceAt && this.data.currentCap < this.data.baseCap) {
      const okSinceMs = new Date(this.data.okSinceAt).getTime();
      const okDuration = Number.isFinite(okSinceMs)
        ? Math.max(0, (safeNow - okSinceMs) / 1000)
        : 0;
      hysteresisRemaining = Math.max(0, Math.round(BUDGET_THRESHOLDS.hysteresisSeconds - okDuration));
    }

    return {
      currentCap: this.data.currentCap,
      baseCap: this.data.baseCap,
      slotsInUse: this.slotsInUse,
      slotsAvailable: this.slotsAvailable,
      activeLeases: this.data.leases.length,
      capSetByRisk: this.data.capSetByRisk,
      okSinceAt: this.data.okSinceAt,
      hysteresisRemainingSeconds: hysteresisRemaining,
    };
  }

  /** Get the raw data for persistence. */
  getData(): BudgetData {
    return cloneBudgetData(this.data);
  }
}
