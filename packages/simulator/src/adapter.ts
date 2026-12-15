/**
 * The AegisFi adapter's price logic, line for line in TypeScript
 * (contracts/aegis-adapter/src/lib.rs). The simulator prices every scenario
 * through this, so a stress test sees exactly what Blend would see.
 *
 * Integers are bigint with Rust's i128 / u64 ranges: an i128 overflow returns
 * `null` (the contract's checked math fails closed with `None`). Parity with
 * the contract is tested against vectors the contract itself generates
 * (test/fixtures/adapter-vectors.json).
 */

export const I128_MIN = -(2n ** 127n);
export const I128_MAX = 2n ** 127n - 1n;
export const U64_MAX = 2n ** 64n - 1n;
export const U32_MAX = 4_294_967_295;
/** Basis points in 1 (`BPS`). */
export const BPS = 10_000n;
/** Blend v2 rejects prices older than this (`BLEND_MAX_PRICE_AGE_SECS`). */
export const BLEND_MAX_PRICE_AGE_SECS = 86_400n;
/** Delay of every queued change (`CONFIG_DELAY_SECS`, D10). */
export const CONFIG_DELAY_SECS = 604_800n;
/** Lower limit of `min_ref_interval_secs` (`MIN_REF_INTERVAL_SECS`, D13): one hour. */
export const MIN_REF_INTERVAL_SECS = 3_600n;
/** Upper limit of `max_ref_step_bps` (`MAX_REF_STEP_BPS`). */
export const MAX_REF_STEP_BPS = 1_000;
/** Source records the contract reads for the confirmation window (`MAX_WINDOW_RECORDS`, D11). */
export const MAX_WINDOW_RECORDS = 12;
/** D17: a fall is confirmed when at least CONFIRM_NUM / CONFIRM_DEN of the recent source records are below the NAV line. */
export const CONFIRM_NUM = 2n;
export const CONFIRM_DEN = 3n;

export type PriceMode = 'Guarded' | 'Fixed';

export interface AssetConfig {
  mode: PriceMode;
  /** i128, oracle decimals. */
  refPrice: bigint;
  /** u32 */
  capBps: number;
  /** u32 */
  hardBandBps: number;
  /** u32, at most 10_000 (never). Below it a price passes and the contract emits `price_below_band` (D14). */
  lowBandBps: number;
  /** u64 seconds, confirmation window above the hard band (D11); 0 = hard breaker (D1). */
  windowSecs: bigint;
  /** u64 seconds */
  maxAgeSecs: bigint;
  /** u32, at most MAX_REF_STEP_BPS (D10). */
  maxRefStepBps: number;
  /** u64 seconds between two ref steps, at least MIN_REF_INTERVAL_SECS (D13). */
  minRefIntervalSecs: bigint;
  /**
   * D17 NAV check (`nav_asset` set on chain). Absent or null = off: a fall
   * passes at once (D14). Guarded only.
   */
  navCheck?: NavCheck | null;
}

/** The D17 fields of a config with a NAV check. */
export interface NavCheck {
  /** u32, 1..9_999: a fall below `min(nav, ref) × (1 − disagree)` needs confirmation. */
  disagreeBps: number;
  /** u64 seconds, 1..(MAX_WINDOW_RECORDS − 1) × source resolution. */
  confirmSecs: bigint;
  /** u64 seconds, 1..86_399: older NAV records are ignored. */
  navMaxAgeSecs: bigint;
  /**
   * D19 standby: u64 seconds, 0..86_399 (absent = 0 = off). While the source
   * has no usable price, for at most this long after the stored last good
   * price, the answer comes from that price and the NAV (`standbyPrice`).
   */
  fallbackSecs?: bigint;
}

/** Where a price sits relative to the bands (`Band`). */
export type Band = 'Below' | 'Inside' | 'Above';

export interface PriceData {
  /** i128, oracle decimals. */
  price: bigint;
  /** u64 seconds. */
  timestamp: bigint;
}

function inI128(v: bigint): boolean {
  return v >= I128_MIN && v <= I128_MAX;
}

function inU64(v: bigint): boolean {
  return v >= 0n && v <= U64_MAX;
}

function isU32(v: number): boolean {
  return Number.isInteger(v) && v >= 0 && v <= U32_MAX;
}

/**
 * True if `config` can exist on chain at all: every field within its Rust
 * type (i128, u32, u64). The contract never sees anything else (XDR decoding
 * rejects it), so the mirror refuses it instead of computing with it.
 */
export function isRepresentable(config: AssetConfig): boolean {
  return (
    (config.mode === 'Guarded' || config.mode === 'Fixed') &&
    typeof config.refPrice === 'bigint' &&
    inI128(config.refPrice) &&
    isU32(config.capBps) &&
    isU32(config.hardBandBps) &&
    isU32(config.lowBandBps) &&
    typeof config.windowSecs === 'bigint' &&
    inU64(config.windowSecs) &&
    typeof config.maxAgeSecs === 'bigint' &&
    inU64(config.maxAgeSecs) &&
    isU32(config.maxRefStepBps) &&
    typeof config.minRefIntervalSecs === 'bigint' &&
    inU64(config.minRefIntervalSecs) &&
    (config.navCheck == null ||
      (isU32(config.navCheck.disagreeBps) &&
        typeof config.navCheck.confirmSecs === 'bigint' &&
        inU64(config.navCheck.confirmSecs) &&
        typeof config.navCheck.navMaxAgeSecs === 'bigint' &&
        inU64(config.navCheck.navMaxAgeSecs) &&
        (config.navCheck.fallbackSecs === undefined || (typeof config.navCheck.fallbackSecs === 'bigint' && inU64(config.navCheck.fallbackSecs)))))
  );
}

function assertConfig(config: AssetConfig): void {
  if (!isRepresentable(config)) throw new RangeError('asset config outside its on-chain types (i128 / u32 / u64)');
}

function assertPriceData(data: PriceData, now: bigint): void {
  if (!inI128(data.price) || !inU64(data.timestamp) || !inU64(now)) throw new RangeError('price data or ledger time outside its on-chain types (i128 / u64)');
}

function assertHistory(history: readonly PriceData[] | null): void {
  if (history === null) return;
  for (const r of history) assertPriceData(r, 0n);
}

/** Rust `i128::checked_mul`. */
export function checkedMul(a: bigint, b: bigint): bigint | null {
  const r = a * b;
  return inI128(r) ? r : null;
}

/** Rust `i128::checked_add`. */
export function checkedAdd(a: bigint, b: bigint): bigint | null {
  const r = a + b;
  return inI128(r) ? r : null;
}

/** Rust integer division of i128 (truncates toward zero, like bigint `/`). */
function div(a: bigint, b: bigint): bigint {
  return a / b;
}

/** `scaled_limit`: `ref × (BPS + bps)` or null on overflow. */
export function scaledLimit(refPrice: bigint, bps: number): bigint | null {
  if (!inI128(refPrice) || !isU32(bps)) throw new RangeError('scaledLimit: ref_price must be an i128 and bps a u32');
  const factor = checkedAdd(BPS, BigInt(bps));
  return factor === null ? null : checkedMul(refPrice, factor);
}

/** `scaled_floor`: `ref × (BPS − bps)` or null on overflow. */
function scaledFloor(refPrice: bigint, bps: number): bigint | null {
  return checkedMul(refPrice, BPS - BigInt(bps));
}

/** `cap_price`: `floor(ref × (1 + cap))`. */
export function capPrice(config: AssetConfig): bigint | null {
  const s = scaledLimit(config.refPrice, config.capBps);
  return s === null ? null : div(s, BPS);
}

/**
 * `band_of`: null for `price <= 0` or an overflowing band limit (fail
 * closed); a price whose `× BPS` overflows is above any band.
 */
export function bandOf(config: AssetConfig, price: bigint): Band | null {
  assertConfig(config);
  if (!inI128(price)) throw new RangeError('price must be an i128');
  if (price <= 0n) return null;
  const upper = scaledLimit(config.refPrice, config.hardBandBps);
  if (upper === null) return null;
  const scaled = checkedMul(price, BPS);
  if (scaled === null) return 'Above';
  if (scaled > upper) return 'Above';
  const floor = scaledFloor(config.refPrice, config.lowBandBps);
  if (floor === null) return null;
  if (scaled < floor) return 'Below';
  return 'Inside';
}

/** `floor_price`: `floor(ref × (1 − low_band))`, the lower band edge. */
export function floorPrice(config: AssetConfig): bigint | null {
  const s = scaledFloor(config.refPrice, config.lowBandBps);
  return s === null ? null : div(s, BPS);
}

/** `clamp_to_cap`: a price at or below the hard band, clamped to the cap. */
function clampToCap(config: AssetConfig, data: PriceData): PriceData | null {
  const scaled = checkedMul(data.price, BPS);
  if (scaled === null) return null;
  const cap = scaledLimit(config.refPrice, config.capBps);
  if (cap === null) return null;
  if (scaled > cap) return { price: div(cap, BPS), timestamp: data.timestamp };
  return data;
}

/** `at_cap`: the cap price with `data`'s timestamp (D15: a price above the hard band). */
function atCap(config: AssetConfig, data: PriceData): PriceData | null {
  const cap = capPrice(config);
  return cap === null ? null : { price: cap, timestamp: data.timestamp };
}

/** `bound_price`: the cap only (historical reads); above the hard band too (D15). No staleness, no window, no lower band. */
export function boundPrice(config: AssetConfig, data: PriceData): PriceData | null {
  assertConfig(config);
  assertPriceData(data, 0n);
  if (data.price <= 0n) return null;
  return checkedMul(data.price, BPS) === null ? atCap(config, data) : clampToCap(config, data);
}

/** `not_above`: a positive price at or below the hard band (inside or below the bands). */
function notAbove(config: AssetConfig, price: bigint): boolean {
  const b = bandOf(config, price);
  return b === 'Inside' || b === 'Below';
}

/** `last_good`: the newest record at or below the hard band, no older than `windowSecs` at `now` (below-band records count, D14/D15). */
export function lastGood(config: AssetConfig, history: readonly PriceData[], now: bigint): PriceData | null {
  let best: PriceData | null = null;
  for (const r of history) {
    if (r.timestamp > now || now - r.timestamp > config.windowSecs) continue;
    if (!notAbove(config, r.price)) continue;
    if (best === null || r.timestamp > best.timestamp) best = r;
  }
  return best;
}

/** `usable_stored`: the stored last good price if it can stand in (D15): not in the future, younger than 24 h, not above the band. */
export function usableStored(config: AssetConfig, stored: PriceData | null, now: bigint): PriceData | null {
  if (stored === null) return null;
  return stored.timestamp <= now && now - stored.timestamp < BLEND_MAX_PRICE_AGE_SECS && notAbove(config, stored.price) ? stored : null;
}

/**
 * `raise_old_drop` (D16): a fallback below the lower band older than
 * `windowSecs` is raised to the lower band edge, so a pushed-down record
 * pinned by holding the source above the hard band stands in for at most the window.
 */
function raiseOldDrop(config: AssetConfig, g: PriceData, now: bigint): PriceData | null {
  const band = bandOf(config, g.price);
  if (band === null) return null;
  if (band !== 'Below' || now - g.timestamp <= config.windowSecs) return g;
  const floor = floorPrice(config);
  if (floor === null) return null;
  return { price: g.price > floor ? g.price : floor, timestamp: g.timestamp };
}

/**
 * `storable` (D16): what `poke` stores for a fresh guarded source record:
 * the record clamped to the cap if it is at or below the hard band, else null.
 */
export function storable(config: AssetConfig, data: PriceData, now: bigint): PriceData | null {
  assertConfig(config);
  assertPriceData(data, now);
  if (data.timestamp > now || now - data.timestamp > config.maxAgeSecs) return null;
  const band = bandOf(config, data.price);
  if (band === null || band === 'Above') return null;
  return clampToCap(config, data);
}

/**
 * `ref_covers_source` (D16): a downward `set_ref_price` with a fresh source
 * price is allowed only while the new cap `ref × (1 + cap)` stays at or above it.
 */
export function refCoversSource(config: AssetConfig, newRef: bigint, sourcePrice: bigint): boolean {
  const cap = scaledLimit(newRef, config.capBps);
  const src = checkedMul(sourcePrice, BPS);
  return cap !== null && src !== null && cap >= src;
}

/**
 * Rust `ref_covers_records` (D13): the new cap covers every positive,
 * not-future record of the source's recent window. False for no usable record.
 */
export function refCoversRecords(config: AssetConfig, newRef: bigint, records: readonly PriceData[], now: bigint): boolean {
  let any = false;
  for (const r of records) {
    if (r.price <= 0n || r.timestamp > now) continue;
    any = true;
    if (!refCoversSource(config, newRef, r.price)) return false;
  }
  return any;
}

/** Rust `within_step`: `|new − old| × BPS ≤ old × step_bps`. */
export function withinStep(oldRef: bigint, newRef: bigint, stepBps: number): boolean {
  const diff = newRef > oldRef ? newRef - oldRef : oldRef - newRef;
  const lhs = checkedMul(diff, BPS);
  const rhs = checkedMul(oldRef, BigInt(stepBps));
  return lhs !== null && rhs !== null && lhs <= rhs;
}

export type RefMove = 'ok' | 'FixedRefLocked' | 'RefBelowSource' | 'RefStepTooLarge' | 'InvalidConfig';

/**
 * `set_ref_price` without the interval check (D13, D14, D16): what a call by
 * the ref updater does. `freshSource` is the source price if it is fresh, else null.
 * A fall that covers the latest source price is free only if it also covers the
 * source's recent window (`window`); otherwise it is one step per interval. A
 * caller that does not model the window passes none: the window is then just
 * the latest price.
 */
export function refMove(config: AssetConfig, newRef: bigint, freshSource: bigint | null, window?: { records: readonly PriceData[]; now: bigint }): RefMove {
  if (config.mode === 'Fixed') return 'FixedRefLocked';
  if (!validateConfig({ ...config, refPrice: newRef })) return 'InvalidConfig';
  if (newRef < config.refPrice && freshSource !== null) {
    if (!refCoversSource(config, newRef, freshSource)) return 'RefBelowSource';
    if (window === undefined || refCoversRecords(config, newRef, window.records, window.now)) return 'ok';
  }
  return newRef === config.refPrice || withinStep(config.refPrice, newRef, config.maxRefStepBps) ? 'ok' : 'RefStepTooLarge';
}

/**
 * `poke` (D15, D16): the stored last good price after a poke at `now`.
 * `lastprice` itself writes nothing; only a poke stores, and only a newer record.
 */
export function pokeStored(config: AssetConfig, source: PriceData | null, now: bigint, answer: PriceData | null, stored: PriceData | null): PriceData | null {
  if (answer === null || source === null || config.mode !== 'Guarded') return stored;
  const next = storable(config, source, now);
  if (next === null) return stored;
  return stored !== null && stored.timestamp >= next.timestamp ? stored : next;
}

/**
 * `check_price`: the full guarded `lastprice` check of the latest source
 * record at ledger time `now`. `history` is what the source's
 * `prices(asset, MAX_WINDOW_RECORDS)` returns (null = none or failing),
 * consulted only when the latest price is above the hard band and the window is on.
 * Above the hard band the answer is never null (D15): the newest last good
 * record (window history or `stored`, the price the last `poke` stored),
 * else the cap. A below-band fallback older than the window stands in only
 * at the lower band edge (D16).
 */
export function checkPrice(config: AssetConfig, data: PriceData, now: bigint, history: readonly PriceData[] | null = null, stored: PriceData | null = null): PriceData | null {
  assertConfig(config);
  assertPriceData(data, now);
  assertHistory(history);
  if (stored !== null) assertPriceData(stored, 0n);
  if (data.timestamp > now || now - data.timestamp > config.maxAgeSecs) return null;
  const band = bandOf(config, data.price);
  if (band === null) return null;
  if (band === 'Inside') return clampToCap(config, data);
  // D14: a drop passes at once, unchanged; the window covers only the upper side.
  if (band === 'Below') return data;
  // D15: a pump never silences the asset.
  const fromWindow = config.windowSecs === 0n || history === null ? null : lastGood(config, history, now);
  const fromStore = usableStored(config, stored, now);
  const good = fromWindow !== null && fromStore !== null ? (fromStore.timestamp > fromWindow.timestamp ? fromStore : fromWindow) : (fromWindow ?? fromStore);
  if (good === null) return atCap(config, data);
  const raised = raiseOldDrop(config, good, now);
  return raised === null ? null : clampToCap(config, raised);
}

/** `nav_line` (D17): `min(nav, ref) × (1 − disagree)`, or null if not positive or overflowing. */
export function navLine(config: AssetConfig, nav: bigint): bigint | null {
  if (config.navCheck == null) return null;
  const base = nav < config.refPrice ? nav : config.refPrice;
  const s = scaledFloor(base, config.navCheck.disagreeBps);
  if (s === null) return null;
  const line = div(s, BPS);
  return line > 0n ? line : null;
}

/**
 * `fall_confirmed` (D17): at least ⅔ of the positive records in
 * `[now − confirmSecs, now]` are below `line`. Also true (fail open) when the
 * records do not reach back to `now − confirmSecs` or none is in the span.
 */
export function fallConfirmed(config: AssetConfig, history: readonly PriceData[], now: bigint, line: bigint): boolean {
  const confirm = config.navCheck?.confirmSecs ?? 0n;
  const from = now > confirm ? now - confirm : 0n;
  let reachesBack = false;
  let total = 0n;
  let below = 0n;
  for (const r of history) {
    if (r.timestamp > now || r.price <= 0n) continue;
    if (r.timestamp <= from) reachesBack = true;
    if (r.timestamp >= from) {
      total++;
      if (r.price < line) below++;
    }
  }
  return !reachesBack || total === 0n || below * CONFIRM_DEN >= total * CONFIRM_NUM;
}

/** What the NAV check (D17) did: `held` is the answer without it and the NAV, when an unconfirmed fall was held. */
export interface Checked {
  out: PriceData;
  held: { before: PriceData; nav: bigint } | null;
}

/**
 * `check_price_nav` (D17): `checkPrice`, then an answer below
 * `ref × (1 − disagree)` and below the NAV line passes only if the source
 * records confirm it; else the answer is the line. `nav` is the NAV oracle's
 * record in the adapter's decimals (null = none or failing). Anything missing
 * gives the `checkPrice` answer: the NAV never lowers it.
 */
export function checkPriceNav(config: AssetConfig, data: PriceData, now: bigint, history: readonly PriceData[] | null = null, stored: PriceData | null = null, nav: PriceData | null = null): Checked | null {
  const out = checkPrice(config, data, now, history, stored);
  if (out === null) return null;
  const n = config.navCheck;
  if (n == null || n.disagreeBps === 0) return { out, held: null };
  const scaled = checkedMul(out.price, BPS);
  const pre = scaledFloor(config.refPrice, n.disagreeBps);
  if (scaled === null || pre === null || scaled >= pre) return { out, held: null };
  if (nav === null) return { out, held: null };
  assertPriceData(nav, 0n);
  if (nav.price <= 0n || nav.timestamp > now || now - nav.timestamp > n.navMaxAgeSecs) return { out, held: null };
  const line = navLine(config, nav.price);
  if (line === null || out.price >= line) return { out, held: null };
  if (history === null || fallConfirmed(config, history, now, line)) return { out, held: null };
  return { out: { price: line, timestamp: out.timestamp }, held: { before: out, nav: nav.price } };
}

/**
 * `standby_price` (D19): the answer while the source has no usable price,
 * from the stored last good price and the NAV together, never from either
 * alone. Null unless the asset has a NAV check with `fallbackSecs > 0`, the
 * stored price is positive, at or below the hard band and at most
 * `fallbackSecs` old, and the NAV is fresh, positive and at least
 * `min(stored, ref) × (1 − disagree)`. The answer is
 * `max(min(nav, stored), navLine(nav))` with the stored price's timestamp.
 */
export function standbyPrice(config: AssetConfig, stored: PriceData | null, now: bigint, nav: PriceData | null): PriceData | null {
  const n = config.navCheck;
  const fallback = n?.fallbackSecs ?? 0n;
  if (n == null || fallback === 0n || n.disagreeBps === 0 || stored === null) return null;
  assertPriceData(stored, now);
  if (stored.price <= 0n || stored.timestamp > now || now - stored.timestamp > fallback || !notAbove(config, stored.price)) return null;
  if (nav === null) return null;
  assertPriceData(nav, 0n);
  if (nav.price <= 0n || nav.timestamp > now || now - nav.timestamp > n.navMaxAgeSecs) return null;
  const anchor = stored.price < config.refPrice ? stored.price : config.refPrice;
  const navScaled = checkedMul(nav.price, BPS);
  const floor = scaledFloor(anchor, n.disagreeBps);
  if (navScaled === null || floor === null || navScaled < floor) return null;
  const low = nav.price < stored.price ? nav.price : stored.price;
  const line = navLine(config, nav.price);
  if (line === null) return null;
  return clampToCap(config, { price: low > line ? low : line, timestamp: stored.timestamp });
}

/** `validate` (what `set_asset_config` / `set_ref_price` accept; the contract also needs a NAV oracle and `confirmSecs ≤ 11 × resolution` for a NAV check). */
export function validateConfig(config: AssetConfig): boolean {
  if (!isRepresentable(config)) return false;
  const n = config.navCheck;
  if (n != null && !(config.mode === 'Guarded' && n.disagreeBps > 0 && BigInt(n.disagreeBps) < BPS && n.confirmSecs > 0n && n.navMaxAgeSecs > 0n && n.navMaxAgeSecs < BLEND_MAX_PRICE_AGE_SECS && (n.fallbackSecs ?? 0n) < BLEND_MAX_PRICE_AGE_SECS)) return false;
  if (config.refPrice <= 0n || config.maxRefStepBps > MAX_REF_STEP_BPS || config.minRefIntervalSecs < MIN_REF_INTERVAL_SECS) return false;
  if (config.mode === 'Fixed') return config.capBps === 0 && config.hardBandBps === 0 && config.lowBandBps === 0 && config.windowSecs === 0n && config.maxAgeSecs === 0n;
  return (
    config.capBps <= config.hardBandBps &&
    BigInt(config.lowBandBps) <= BPS &&
    config.windowSecs < BLEND_MAX_PRICE_AGE_SECS &&
    config.maxAgeSecs > 0n &&
    config.maxAgeSecs < BLEND_MAX_PRICE_AGE_SECS &&
    scaledLimit(config.refPrice, config.hardBandBps) !== null
  );
}

/**
 * `lastprice(asset)` given the asset's config (null = not configured, D3),
 * the source oracle's answer (null = no price / failing source), the ledger
 * time and the source's history, newest first (the contract reads the newest
 * MAX_WINDOW_RECORDS) and the stored last good price (D15). There is no pause.
 * With no usable source price the D19 standby answers, if it is on.
 */
export function lastprice(config: AssetConfig | null, source: PriceData | null, now: bigint, history: readonly PriceData[] | null = null, stored: PriceData | null = null, nav: PriceData | null = null): PriceData | null {
  if (config === null) return null;
  assertConfig(config);
  if (!inU64(now)) throw new RangeError('ledger time must be a u64');
  if (config.mode === 'Fixed') return { price: config.refPrice, timestamp: now };
  // D19: no usable source price falls to the standby (null unless it is on).
  if (source === null) return standbyPrice(config, stored, now, nav);
  return checkPriceNav(config, source, now, history === null ? null : history.slice(0, MAX_WINDOW_RECORDS), stored, nav)?.out ?? standbyPrice(config, stored, now, nav);
}

/**
 * Blend v2's price load on top of `lastprice` (pool.rs:119-131): `None`
 * reverts the whole transaction; older than 24 h or `<= 0` is `InvalidPrice`.
 * Returns the price Blend uses, or null where Blend's transaction fails.
 */
export function blendLoadPrice(data: PriceData | null, now: bigint): bigint | null {
  if (data === null) return null;
  assertPriceData(data, now);
  if (data.timestamp + BLEND_MAX_PRICE_AGE_SECS < now || data.price <= 0n) return null;
  return data.price;
}

/**
 * The adapter's answer as Blend sees it, for a source price and age, and
 * optionally the source's earlier records (newest first) for the window.
 */
export function adapterPrice(config: AssetConfig, sourcePrice: bigint, ageSecs: bigint, now: bigint, history: readonly PriceData[] | null = null, stored: PriceData | null = null, nav: PriceData | null = null): bigint | null {
  if (ageSecs > now) throw new RangeError('ageSecs exceeds the ledger time (u64 timestamps cannot be negative)');
  const latest = { price: sourcePrice, timestamp: now - ageSecs };
  // The source's `prices` includes the latest record, newest first.
  const records = history === null ? null : [latest, ...history];
  return blendLoadPrice(lastprice(config, latest, now, records, stored, nav), now);
}

/** A raw SEP-40 source read directly by Blend (no adapter): Blend's own checks only. */
export function rawPrice(sourcePrice: bigint, ageSecs: bigint, now: bigint): bigint | null {
  if (ageSecs > now) throw new RangeError('ageSecs exceeds the ledger time (u64 timestamps cannot be negative)');
  return blendLoadPrice({ price: sourcePrice, timestamp: now - ageSecs }, now);
}
