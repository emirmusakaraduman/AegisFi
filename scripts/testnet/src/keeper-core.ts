/**
 * Keeper for the adapter's stored last good price (D15, D16): the pure part.
 *
 * Above the hard band the adapter answers the newest good record of its window
 * or its stored `LastGood(asset)`, else the cap. Since D16 `lastprice` writes
 * nothing (a conditional write would make Blend's footprint depend on the
 * price); only `poke` stores, and it stores `min(price, cap)` of a fresh source
 * record that is not above the hard band. Without a keeper the stored price
 * ages, and a pump held past the window is answered with the cap instead of an
 * honest price. The keeper calls `poke(asset)` so that does not happen.
 *
 * `planPokes` decides, per asset, whether a `poke` would store anything and
 * whether it is due. keeper.ts reads the chain, calls it and sends the pokes.
 */
import type { AdapterConfigView, PriceRecord } from './status-checks.ts';

/** Blend rejects price timestamps older than this; the adapter uses `LastGood` only below it. */
export const LAST_GOOD_MAX_AGE_SECS = 86_400;

/** Ledgers in a day (5 s each); the pool guard's TTL is 30 days, extended to 30 when below 29. */
const LEDGERS_PER_DAY = 17_280;
/** Extend the pool guard's instance when fewer than this many days are left (status warns below 20). */
export const GUARD_EXTEND_BELOW_DAYS = 25;

/**
 * Whether the pool guard's instance needs an `extend_ttl` now. No price read
 * touches the guard, so without this its TTL runs out after 30 days idle: an
 * archived guard cannot stop borrowing until it is restored. `liveUntil` is the
 * ledger its instance lives until (null: unknown, extend to be safe).
 */
export function guardExtendDue(liveUntil: number | null, currentLedger: number, belowDays: number = GUARD_EXTEND_BELOW_DAYS): boolean {
  if (liveUntil === null) return true;
  return (liveUntil - currentLedger) / LEDGERS_PER_DAY < belowDays;
}

export interface KeeperThresholds {
  /** Poke when the stored price is at least this old (s) and the source has a newer storable record. */
  refreshSecs: number;
  /** Stored price older than this (s): warn, it is close to being unusable. */
  warnAgeSecs: number;
}

export const DEFAULT_KEEPER_THRESHOLDS: KeeperThresholds = {
  // Only poke stores (D16): keep the stored price within one keeper round of the source.
  refreshSecs: 300,
  warnAgeSecs: 6 * 3600,
};

export interface KeeperAssetInput {
  asset: string;
  label: string;
  config: AdapterConfigView | null;
  /** The source oracle's `lastprice`. */
  sourcePrice: PriceRecord | null;
  /** The adapter's `last_good_price`. */
  lastGood: PriceRecord | null;
}

export type KeeperAction = 'poke' | 'skip';

export interface KeeperDecision {
  asset: string;
  label: string;
  action: KeeperAction;
  /** Why: one short sentence. */
  reason: string;
  /** Age of the stored last good price (s), null when none is stored. */
  storedAgeSecs: number | null;
  /** The stored price is missing or older than `warnAgeSecs`, and this poke will not refresh it. */
  warn: boolean;
}

/** Same comparison as the contract's `bound_price` (`price × 10⁴ > ref × (10⁴ + hard_band)`). */
export function aboveHardBand(c: AdapterConfigView, price: bigint): boolean {
  return price * 10_000n > c.ref_price * BigInt(10_000 + c.hard_band_bps);
}

/** The cap price `ref × (1 + cap)`, floored like the contract's `scaled_limit`. */
export function capPrice(c: AdapterConfigView): bigint {
  return (c.ref_price * BigInt(10_000 + c.cap_bps)) / 10_000n;
}

/**
 * Would `poke` now store the source record? Mirrors the contract's `storable` +
 * `remember_good`: fresh, positive, not above the hard band; stored as
 * `min(price, cap)` (D16), so a stored price never exceeds the cap.
 */
export function storable(c: AdapterConfigView, src: PriceRecord | null, now: number): { ok: boolean; why: string; stored: bigint | null } {
  const no = (why: string) => ({ ok: false, why, stored: null });
  if (!src) return no('the source has no price');
  if (src.price <= 0n) return no('the source price is not positive');
  if (src.timestamp > now) return no('the source timestamp is in the future');
  if (now - src.timestamp > c.max_age_secs) return no(`the source price is ${now - src.timestamp} s old (max_age_secs ${c.max_age_secs})`);
  if (aboveHardBand(c, src.price)) return no('the source is above the hard band (the stored price is kept, D15)');
  const cap = capPrice(c);
  return { ok: true, why: '', stored: src.price > cap ? cap : src.price };
}

export function planPokes(assets: KeeperAssetInput[], now: number, t: KeeperThresholds = DEFAULT_KEEPER_THRESHOLDS): KeeperDecision[] {
  return assets.map((a) => {
    const storedAgeSecs = a.lastGood ? now - a.lastGood.timestamp : null;
    const stale = storedAgeSecs === null || storedAgeSecs >= t.warnAgeSecs;
    const skip = (reason: string, warn = false): KeeperDecision => ({ asset: a.asset, label: a.label, action: 'skip', reason, storedAgeSecs, warn });
    if (!a.config) return skip('not configured in the adapter');
    if (a.config.mode === 'Fixed') return skip('Fixed mode: no source price is used (D2)');
    const s = storable(a.config, a.sourcePrice, now);
    if (!s.ok) return skip(`poke would store nothing: ${s.why}`, stale);
    if (a.lastGood && a.sourcePrice!.timestamp <= a.lastGood.timestamp) return skip('the stored price is already the latest source record');
    if (storedAgeSecs !== null && storedAgeSecs < t.refreshSecs) return skip(`the stored price is ${storedAgeSecs} s old (refresh at ${t.refreshSecs} s)`);
    return {
      asset: a.asset,
      label: a.label,
      action: 'poke',
      reason: storedAgeSecs === null ? 'no last good price stored yet' : `the stored price is ${storedAgeSecs} s old`,
      storedAgeSecs,
      warn: false,
    };
  });
}

/** One line per decision, for the terminal. */
export function formatDecision(d: KeeperDecision): string {
  const age = d.storedAgeSecs === null ? 'none' : `${d.storedAgeSecs} s`;
  return `${d.label.padEnd(8)} ${d.action.padEnd(4)} stored ${age.padEnd(9)} ${d.reason}${d.warn ? '  [warning: the stored price will not cover a pump held past the window]' : ''}`;
}
