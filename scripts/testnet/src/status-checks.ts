/**
 * One-shot status checks for an AegisFi adapter and the Blend pool that uses
 * it. Pure: a snapshot read from the chain goes in, findings come out. Nothing
 * here schedules, stores history or sends alerts: the continuous monitor
 * (monitor.ts, monitor-core.ts) does that on top of these checks.
 */
import { SCALAR_7, capPriceOf, maxBorrow } from './blend.ts';
import { DEFAULT_NAV_THRESHOLDS, compareToNav, type NavThresholds } from './nav-core.ts';

export const STATUS_REPORT_SCHEMA = 'aegisfi.status-report';
export const STATUS_REPORT_VERSION = '1.3.0';

/** Ledgers per day at 5 s (the adapter's own `DAY_IN_LEDGERS`). */
export const LEDGERS_PER_DAY = 17_280;

/** Blend refuses prices older than this (`docs/INTERFACES.md` §2). */
export const BLEND_MAX_PRICE_AGE_SECS = 86_400;

export const POOL_STATUS_NAMES: Record<number, string> = {
  0: 'admin active',
  1: 'active',
  2: 'admin on-ice',
  3: 'on-ice',
  4: 'admin frozen',
  5: 'frozen',
  6: 'setup',
};

export type Severity = 'info' | 'warning' | 'alert';

export interface StatusFinding {
  code: string;
  severity: Severity;
  /** What the finding is about: `adapter`, `pool`, or an asset label. */
  subject: string;
  message: string;
}

export interface PriceRecord {
  price: bigint;
  timestamp: number;
}

export interface AdapterConfigView {
  mode: 'Guarded' | 'Fixed';
  ref_price: bigint;
  cap_bps: number;
  hard_band_bps: number;
  low_band_bps: number;
  window_secs: number;
  max_age_secs: number;
  max_ref_step_bps: number;
  min_ref_interval_secs: number;
  /** D17 NAV check; null = off, undefined = an adapter from before D17. */
  nav?: { disagree_bps: number; confirm_secs: number; nav_max_age_secs: number; /** D19; absent before D19. */ fallback_secs?: number } | null;
}

export interface AssetStatusInput {
  /** SAC or token contract address (`Asset::Stellar`). */
  asset: string;
  label: string;
  config: AdapterConfigView | null;
  queued: { config: AdapterConfigView; eta: number } | null;
  /** Ledger time of the last immediate `set_ref_price`, or null if never. */
  refStepAt: number | null;
  /** The adapter's `lastprice`, i.e. what Blend sees. */
  adapterPrice: PriceRecord | null;
  /**
   * The source oracle's `lastprice`; undefined when not read (unconfigured).
   * Read for Fixed assets too: the adapter never asks the source for them, but
   * the monitor checks the market price against the peg (D2).
   */
  sourcePrice?: PriceRecord | null | undefined;
  sourceError?: string | null | undefined;
  /** live-until ledger of the asset's `Config` entry. */
  configLiveUntil: number | null;
  /** The adapter's `last_good_price` (stored by `poke` only, D16); undefined when not read. */
  lastGood?: PriceRecord | null | undefined;
  /**
   * The source's recent records (`prices(asset, n)`), any order; undefined
   * when not read. Used for the one-record drop (D12) and gap (D3) checks.
   */
  sourceHistory?: PriceRecord[] | null | undefined;
  /**
   * Traded volume of the asset's market over the last `windowSecs`, in USD
   * (Horizon trade aggregations, SDEX and classic AMM). Undefined when no
   * market is configured for it (`AEGIS_MONITOR_MARKETS`), null when the read failed.
   */
  market?: { volumeUsd: number; trades: number; windowSecs: number; recentVolumeUsd?: number | undefined; recentSecs?: number | undefined } | null | undefined;
  /**
   * A Fixed asset's price on an independent market (Horizon trade aggregations,
   * `AEGIS_MONITOR_PEG_MARKETS`): the volume-weighted price over `windowSecs`, in the
   * counter stablecoin. Undefined when none is configured, null when the read failed.
   */
  pegMarket?: { price: number; trades: number; volumeUsd: number; windowSecs: number; xlmUsd?: number | undefined } | null | undefined;
  /**
   * An independent NAV feed's price in USD (`AEGIS_NAV_ORACLE`, D17 groundwork);
   * undefined when no NAV feed is watched, null when it has no price.
   */
  nav?: { value: number; timestamp: number } | null | undefined;
}

export interface PoolReserveInput {
  asset: string;
  label: string;
  decimals: number;
  /** 7-decimal ratios as stored by Blend. */
  cFactor: number;
  lFactor: number;
  supplyCap: bigint;
  enabled: boolean;
  /** Underlying units: b_supply × b_rate / 1e12 (Blend `Reserve::total_supply`). */
  totalSupply: bigint;
  totalLiabilities: bigint;
}

export interface PoolStatusInput {
  id: string;
  status: number;
  oracle: string;
  reserves: PoolReserveInput[];
  instanceLiveUntil: number | null;
  /** The pool's share of the backstop LP, if the backstop was read. */
  backstop: { blnd: bigint; usdc: bigint; thresholdMet: boolean } | null;
}

export interface StatusSnapshot {
  network: string;
  ledger: { sequence: number; timestamp: number };
  adapter: {
    id: string;
    decimals: number;
    sourceDecimals: number | null;
    admin: string;
    pendingAdmin: string | null;
    guardian: string;
    queuedGuardian: { address: string; eta: number } | null;
    /** Signs set_ref_price (D13); undefined when not read (older snapshots). */
    refUpdater?: string | null | undefined;
    queuedRefUpdater?: { address: string; eta: number } | null | undefined;
    source: string;
    queuedSource: { address: string; eta: number } | null;
    /** The source's `resolution()` in seconds; undefined when not read. */
    sourceResolutionSecs?: number | null | undefined;
    /** D17: the adapter's NAV oracle (null = none) and a queued change; undefined for an adapter from before D17. */
    navOracle?: string | null | undefined;
    queuedNavOracle?: { address: string | null; eta: number } | null | undefined;
    instanceLiveUntil: number | null;
    codeLiveUntil: number | null;
    assets: AssetStatusInput[];
  };
  pool: PoolStatusInput | null;
  /** The pool guard (D15/D16), when known: its queued pool-admin move. */
  guard?: {
    id: string;
    /** A guard admin handover proposed and not yet accepted. There is no delay and no veto (D16): it takes effect the moment that address accepts. */
    pendingAdmin?: string | null | undefined;
    /** Ledger until which the guard's instance lives; nothing extends it but a call (extend_ttl, anyone). */
    instanceLiveUntil?: number | null | undefined;
    queuedPoolAdmin: { address: string; eta: number } | null;
    /** D18: per pool reserve, its limit and a queued limit; undefined for a guard from before D18. */
    limits?: Record<string, { limit: GuardLimit | null; queued: { limit: GuardLimit; eta: number } | null }> | undefined;
  } | null | undefined;
}

/** Pool guard `ReserveLimit` (D18). c and l factors with 7 decimals, supply cap in token units. */
export interface GuardLimit {
  maxCFactor: number;
  maxLFactor: number;
  maxSupplyCap: bigint;
}

export interface StatusThresholds {
  /** TTL below this many days: warning; the adapter extends to 30 days. */
  ttlWarnDays: number;
  /** TTL below this many days: alert. */
  ttlAlertDays: number;
  /** A Guarded ref older than this many days: REF_NOT_UPDATED. */
  staleRefDays: number;
  /** Source price older than this share of `max_age_secs`: SOURCE_AGING. */
  sourceAgingShare: number;
  /** Reserve supply above this share of `supply_cap`: SUPPLY_NEAR_CAP. */
  supplyNearCapShare: number;
  /** Fixed assets (D2): FIXED_PEG_BREAK when the source price leaves [pegLow, pegHigh] × ref_price. */
  pegLow: number;
  pegHigh: number;
  /** A peg price older than this (s) is not judged: an old quote says nothing about the peg now. */
  pegMaxAgeSecs: number;
  /** Peg drift warning band (inside pegLow-pegHigh), D2. */
  pegWarnLow: number;
  pegWarnHigh: number;
  /** An independent peg market with fewer trades than this in its window is not judged (FIXED_PEG_MARKET_UNREAD). */
  pegMarketMinTrades: number;
  /** The source and the independent market differ by more than this many bps: FIXED_PEG_SOURCE_DISAGREE. */
  pegDisagreeBps: number;
  /** A Guarded price above ref x (1 + nearCapShare x cap) is close to the cap (D15). */
  nearCapShare: number;
  /** One source record this far below the previous one is a sudden drop (D12). */
  suddenDropBps: number;
  /** Below this market volume in USD (over the market window) a sudden drop is treated as a likely push (D12). */
  thinVolumeUsd: number;
  /** Standing thin-market check (g): under this USD volume in the last 30 min ... */
  thinRecentVolumeUsd: number;
  /** ... or under this many trades in the market window (1 h): THIN_MARKET. */
  thinMinTrades: number;
  /** A gap between source records over this many resolutions is a source outage (D3). */
  sourceGapResolutions: number;
  /** Source vs independent NAV feed (D17 groundwork). */
  nav: NavThresholds;
}

export const DEFAULT_STATUS_THRESHOLDS: StatusThresholds = {
  ttlWarnDays: 20,
  ttlAlertDays: 7,
  staleRefDays: 7,
  sourceAgingShare: 0.5,
  supplyNearCapShare: 0.9,
  pegLow: 0.99,
  pegHigh: 1.01,
  pegMaxAgeSecs: 3_600,
  pegWarnLow: 0.995,
  pegWarnHigh: 1.005,
  pegMarketMinTrades: 5,
  pegDisagreeBps: 100,
  nearCapShare: 0.8,
  suddenDropBps: 500,
  thinVolumeUsd: 10_000,
  thinRecentVolumeUsd: 500,
  thinMinTrades: 3,
  sourceGapResolutions: 3,
  nav: DEFAULT_NAV_THRESHOLDS,
};

export type PriceState = 'fixed' | 'in_band' | 'clamped' | 'above_band' | 'below_low_band' | 'standby' | 'no_price' | 'unconfigured';

export interface AssetStatus {
  asset: string;
  label: string;
  mode: AdapterConfigView['mode'] | null;
  refPrice: number | null;
  capPrice: number | null;
  sourcePrice: number | null;
  sourceAgeSecs: number | null;
  /** What Blend reads now; null = `None` (Blend reverts every call that prices this asset). */
  adapterPrice: number | null;
  /** Source vs ref in bps (positive = above ref). */
  deviationBps: number | null;
  state: PriceState;
  /** The adapter answered with an older good price (window record or stored last good price) instead of the latest (D11, D15). */
  windowFallback: boolean;
  configTtlDays: number | null;
  /** D17 NAV check (report 1.2.0): null = off; absent for an adapter from before D17. */
  navCheck?: { disagreeBps: number; confirmSecs: number; navMaxAgeSecs: number; fallbackSecs?: number } | null;
  /** The NAV used for the cross-check, in USD, when one was read. */
  navPrice?: number | null;
}

export interface ReserveStatus {
  asset: string;
  label: string;
  cFactor: number;
  lFactor: number;
  supplyCap: number;
  totalSupply: number;
  supplyCapUsed: number | null;
  /** Guarded collateral reserves: supply_cap × cap price × c_factor, in debt units (D2: USDC fixed at its ref). */
  bMax: number | null;
  /** D18: the same bound from the pool guard's limits (max supply_cap × cap price × max c_factor); what the pool admin cannot exceed without the guard's 7-day queue. */
  bMaxLimit?: number | null | undefined;
}

export interface StatusReport {
  schema: typeof STATUS_REPORT_SCHEMA;
  schemaVersion: typeof STATUS_REPORT_VERSION;
  generatedAt: string;
  network: string;
  ledger: { sequence: number; timestamp: number };
  adapter: {
    id: string;
    admin: string;
    guardian: string;
    source: string;
    decimals: number;
    instanceTtlDays: number | null;
    codeTtlDays: number | null;
    /** D17 (report 1.2.0): null = none; absent for an adapter from before D17. */
    navOracle?: string | null;
  };
  assets: AssetStatus[];
  pool: { id: string; status: number; statusName: string; oracle: string; reserves: ReserveStatus[]; backstopThresholdMet: boolean | null } | null;
  findings: StatusFinding[];
  /** Worst severity found: `ok` when there is nothing above info. */
  verdict: 'ok' | 'warning' | 'alert';
}

const bps = (n: number) => n / 10_000;

/** Evaluate a snapshot. `now` only stamps the report; ages use the ledger time. */
export function evaluateStatus(s: StatusSnapshot, t: StatusThresholds = DEFAULT_STATUS_THRESHOLDS, now: Date = new Date()): StatusReport {
  const findings: StatusFinding[] = [];
  const add = (severity: Severity, code: string, subject: string, message: string) => findings.push({ code, severity, subject, message });
  const scale = 10 ** s.adapter.decimals;
  const toNum = (v: bigint) => Number(v) / scale;
  const ttlDays = (liveUntil: number | null) => (liveUntil === null ? null : (liveUntil - s.ledger.sequence) / LEDGERS_PER_DAY);
  const at = (eta: number) => `${new Date(eta * 1000).toISOString()}${eta <= s.ledger.timestamp ? ' (passed: anyone can apply it now)' : ''}`;

  const checkTtl = (subject: string, what: string, liveUntil: number | null) => {
    const days = ttlDays(liveUntil);
    if (days === null) return;
    if (days < t.ttlAlertDays) add('alert', 'TTL_CRITICAL', subject, `${what} expires in ${days.toFixed(1)} days (ledger ${liveUntil}). Call extend_ttl now; an archived entry must be restored before the adapter answers.`);
    else if (days < t.ttlWarnDays) add('warning', 'TTL_LOW', subject, `${what} expires in ${days.toFixed(1)} days. Call extend_ttl (anyone can).`);
  };

  // --- Adapter ------------------------------------------------------------------
  const a = s.adapter;
  if (a.sourceDecimals !== null && a.sourceDecimals !== a.decimals) {
    add('alert', 'DECIMALS_MISMATCH', 'adapter', `The source oracle reports ${a.sourceDecimals} decimals, the adapter ${a.decimals}: every Guarded price is off by 10^${a.sourceDecimals - a.decimals}.`);
  }
  if (a.pendingAdmin) add('warning', 'PENDING_ADMIN', 'adapter', `Admin handover proposed to ${a.pendingAdmin}; it takes effect when that address calls accept_admin. Check it was intended.`);
  if (a.queuedSource) add('warning', 'QUEUED_SOURCE_ORACLE', 'adapter', `Source oracle change to ${a.queuedSource.address} queued, ETA ${at(a.queuedSource.eta)}. The guardian or admin can cancel it.`);
  if (a.queuedNavOracle) add('warning', 'QUEUED_NAV_ORACLE', 'adapter', `NAV oracle change to ${a.queuedNavOracle.address ?? 'none (removal)'} queued, ETA ${at(a.queuedNavOracle.eta)}. The guardian or admin can cancel it (D17).`);
  if (a.queuedGuardian) add('warning', 'QUEUED_GUARDIAN', 'adapter', `Guardian change to ${a.queuedGuardian.address} queued, ETA ${at(a.queuedGuardian.eta)}. Only the admin can cancel it.`);
  checkTtl('adapter', 'Adapter instance', a.instanceLiveUntil);
  checkTtl('adapter', 'Adapter wasm code', a.codeLiveUntil);

  const assets: AssetStatus[] = a.assets.map((x) => {
    const c = x.config;
    const base: AssetStatus = {
      asset: x.asset,
      label: x.label,
      mode: c?.mode ?? null,
      refPrice: c ? toNum(c.ref_price) : null,
      capPrice: c && c.mode === 'Guarded' ? toNum(capPriceOf(c.ref_price, c.cap_bps)) : null,
      sourcePrice: x.sourcePrice ? toNum(x.sourcePrice.price) : null,
      sourceAgeSecs: x.sourcePrice ? s.ledger.timestamp - x.sourcePrice.timestamp : null,
      adapterPrice: x.adapterPrice ? toNum(x.adapterPrice.price) : null,
      deviationBps: c && x.sourcePrice ? Math.round((Number(x.sourcePrice.price) / Number(c.ref_price) - 1) * 10_000) : null,
      state: 'in_band',
      windowFallback: false,
      configTtlDays: ttlDays(x.configLiveUntil),
      ...(c && c.nav !== undefined
        ? { navCheck: c.nav ? { disagreeBps: c.nav.disagree_bps, confirmSecs: c.nav.confirm_secs, navMaxAgeSecs: c.nav.nav_max_age_secs, ...(c.nav.fallback_secs !== undefined ? { fallbackSecs: c.nav.fallback_secs } : {}) } : null }
        : {}),
      ...(x.nav !== undefined ? { navPrice: x.nav ? x.nav.value : null } : {}),
    };
    if (!c) {
      add('alert', 'ASSET_NOT_CONFIGURED', x.label, `The adapter has no config for ${x.asset}: lastprice returns None (D3), so every Blend call that prices it reverts.`);
      return { ...base, state: 'unconfigured' };
    }
    checkTtl(x.label, 'Asset config entry', x.configLiveUntil);
    if (x.queued) {
      const changed = (Object.keys(c) as (keyof AdapterConfigView)[]).filter((k) => String(c[k]) !== String(x.queued!.config[k]));
      add('warning', 'QUEUED_CONFIG', x.label, `Config change queued (${changed.map((k) => `${k} ${String(c[k])} → ${String(x.queued!.config[k])}`).join(', ') || 'no field differs'}), ETA ${at(x.queued.eta)}. The guardian or admin can cancel it.`);
    }
    if (c.mode === 'Fixed') {
      if (!x.adapterPrice) add('alert', 'ADAPTER_PRICE_NONE', x.label, 'Fixed asset returns None.');
      // D2: the adapter answers ref_price without asking the source. Watch the market price instead.
      const ref = toNum(c.ref_price);
      if (x.sourcePrice) {
        const market = toNum(x.sourcePrice.price);
        const age = s.ledger.timestamp - x.sourcePrice.timestamp;
        if (age > t.pegMaxAgeSecs) {
          add('warning', 'FIXED_PEG_UNMONITORED', x.label, `The source's price for ${x.label} is ${age} s old (over ${t.pegMaxAgeSecs} s): its peg cannot be judged from it.`);
        } else if (market < ref * t.pegLow || market > ref * t.pegHigh) {
          add('alert', 'FIXED_PEG_BREAK', x.label, `The source oracle prices ${x.label} at ${market} (${age} s old), outside ${ref * t.pegLow}–${ref * t.pegHigh}. The adapter still answers the fixed ${ref} (D2): B_max in ${x.label} no longer matches its market value. If the de-peg holds, stop new borrowing (pool guard) and review the fixed price (GOVERNANCE.md §3.7).`);
        } else if (market < ref * t.pegWarnLow || market > ref * t.pegWarnHigh) {
          add('warning', 'FIXED_PEG_DRIFT', x.label, `The source oracle prices ${x.label} at ${market} (${age} s old), outside ${ref * t.pegWarnLow}–${ref * t.pegWarnHigh} but inside the break band. Watch it; the adapter answers the fixed ${ref} (D2).`);
        }
      } else {
        add('info', 'FIXED_PEG_UNMONITORED', x.label, `The source oracle has no price for ${x.label}${x.sourceError ? ` (${x.sourceError})` : ''}: its peg cannot be watched.`);
      }
      // An independent market (not the source oracle): the source can be wrong or fed by the pool's own admin (testnet mock).
      if (x.pegMarket !== undefined) {
        const pm = x.pegMarket;
        if (!pm || pm.trades < t.pegMarketMinTrades) {
          add('warning', 'FIXED_PEG_MARKET_UNREAD', x.label, pm ? `The independent ${x.label} market had ${pm.trades} trades in ${Math.round(pm.windowSecs / 60)} min (under ${t.pegMarketMinTrades}): its price is not judged. The source oracle is then the only peg signal.` : `The independent ${x.label} market could not be read (Horizon, or the source has no fresh XLM price for a USDC/XLM market): the source oracle is the only peg signal.`);
        } else if (pm.price < ref * t.pegLow || pm.price > ref * t.pegHigh) {
          const src = x.sourcePrice ? `The source oracle says ${toNum(x.sourcePrice.price)}${s.ledger.timestamp - x.sourcePrice.timestamp > t.pegMaxAgeSecs ? ' (old)' : ''}. ` : 'The source oracle has no price. ';
          add('alert', 'FIXED_PEG_MARKET_BREAK', x.label, `The independent market prices ${x.label} at ${pm.price.toFixed(4)} (${pm.trades} trades, $${pm.volumeUsd.toFixed(0)} in ${Math.round(pm.windowSecs / 60)} min), outside ${ref * t.pegLow}–${ref * t.pegHigh}. ${src}The adapter still answers the fixed ${ref} (D2). ${pm.xlmUsd !== undefined ? `Priced through USDC/XLM × the source\'s XLM at ${pm.xlmUsd}: a wrong source XLM price looks like a USDC move, so check XLM too.` : 'The counter is another stablecoin, so one of the two may be off: check both.'} If the de-peg holds, stop new borrowing (pool guard) and review the fixed price (GOVERNANCE.md §3.7).`);
        } else if (x.sourcePrice && s.ledger.timestamp - x.sourcePrice.timestamp <= t.pegMaxAgeSecs) {
          const bps = Math.abs(toNum(x.sourcePrice.price) - pm.price) / pm.price * 10_000;
          if (bps > t.pegDisagreeBps) add('warning', 'FIXED_PEG_SOURCE_DISAGREE', x.label, `The source oracle prices ${x.label} at ${toNum(x.sourcePrice.price)} but the independent market at ${pm.price.toFixed(4)} (${Math.round(bps)} bps apart, limit ${t.pegDisagreeBps}). One of them is wrong: the peg alarms that rest on the source alone cannot be trusted until they agree.`);
        }
      }
      return { ...base, state: x.adapterPrice ? 'fixed' : 'no_price' };
    }

    // Guarded
    if (x.refStepAt !== null && s.ledger.timestamp - x.refStepAt > t.staleRefDays * 86_400) {
      add('warning', 'REF_NOT_UPDATED', x.label, `ref_price last stepped ${((s.ledger.timestamp - x.refStepAt) / 86_400).toFixed(1)} days ago. Check it against the issuer's NAV (GOVERNANCE.md §3.1).`);
    } else if (x.refStepAt === null) {
      add('info', 'REF_NEVER_STEPPED', x.label, 'ref_price has not been stepped since the asset was configured; check it against the issuer\'s NAV.');
    }
    let state: PriceState = 'in_band';
    const src = x.sourcePrice;
    const standbyOn = (c.nav?.fallback_secs ?? 0) > 0;
    const recovery = standbyOn
      ? `Recovery: GOVERNANCE.md §3.6 (stop new borrowing through the pool guard at once: the D19 standby answers from the stored price and the NAV for at most ${c.nav!.fallback_secs} s and cannot see a fall; then queue a source with the same base and decimals).`
      : 'Recovery: GOVERNANCE.md §3.6 (stop new borrowing through the pool guard, then queue a source with the same base and decimals; there is no automatic backup source, D3).';
    // D19: the source has no usable price but the adapter still answers: the standby.
    const sourceUsable = !!src && !x.sourceError && s.ledger.timestamp - src.timestamp <= c.max_age_secs && src.price > 0n;
    if (!sourceUsable && x.adapterPrice && standbyOn) {
      state = 'standby';
      const lastAge = s.ledger.timestamp - x.adapterPrice.timestamp;
      add('alert', 'SOURCE_STANDBY', x.label, `The source has no usable price; the adapter answers ${toNum(x.adapterPrice.price)} from its stored last good price (${lastAge} s old) and the NAV (D19). It stops at ${c.nav!.fallback_secs} s after that price (${Math.max(0, c.nav!.fallback_secs! - lastAge)} s left), then returns None (D3). The standby cannot see a fall: stop new borrowing (pool guard) now. ${recovery}`);
    }
    if (x.sourceError) add('alert', 'SOURCE_READ_FAILED', x.label, `The source oracle call failed: ${x.sourceError}. The adapter treats this as no price. ${recovery}`);
    if (!src) {
      if (!x.sourceError) add('alert', 'SOURCE_NO_PRICE', x.label, `The source oracle has no price for this asset. ${recovery}`);
    } else {
      const age = s.ledger.timestamp - src.timestamp;
      if (age > c.max_age_secs) add('alert', 'SOURCE_STALE', x.label, `The source price is ${age} s old, over max_age_secs ${c.max_age_secs}: the adapter ${state === 'standby' ? 'answers from its standby (D19)' : 'returns None'}. ${recovery}`);
      else if (age > c.max_age_secs * t.sourceAgingShare) add('warning', 'SOURCE_AGING', x.label, `The source price is ${age} s old (max_age_secs ${c.max_age_secs}).`);
      const ref = Number(c.ref_price);
      const p = Number(src.price);
      if (p > ref * (1 + bps(c.hard_band_bps))) {
        state = 'above_band';
        add('alert', 'ABOVE_HARD_BAND', x.label, `Source ${toNum(src.price)} is above the hard band ${toNum(c.ref_price) * (1 + bps(c.hard_band_bps))} (+${c.hard_band_bps} bps). The adapter answers the last good price (the newest in-band record${c.window_secs > 0 ? ` of the past ${c.window_secs} s` : ''} or its stored last good price, under 24 h old), else the cap (D15); it never returns None, so liquidations keep running. A manipulation, or a NAV move that needs a ref update.`);
      } else if (p > ref * (1 + bps(c.cap_bps))) {
        state = 'clamped';
        add('warning', 'PRICE_CLAMPED', x.label, `Source ${toNum(src.price)} is above the cap ${toNum(capPriceOf(c.ref_price, c.cap_bps))}; Blend sees the cap. Fine for a spike; if it lasts, ref_price may be behind the NAV.`);
      } else if (c.cap_bps > 0 && p > ref * (1 + bps(c.cap_bps) * t.nearCapShare)) {
        add('warning', 'NEAR_CAP', x.label, `Source ${toNum(src.price)} has used over ${Math.round(t.nearCapShare * 100)}% of the cap's headroom (cap ${toNum(capPriceOf(c.ref_price, c.cap_bps))}, +${c.cap_bps} bps). A small push reaches the cap, where borrowing against ${x.label} is at its bound. If the NAV rose, step ref_price up; if not, watch for a pump.`);
      } else if (c.low_band_bps < 10_000 && p < ref * (1 - bps(c.low_band_bps))) {
        state = 'below_low_band';
        add('warning', 'BELOW_LOW_BAND', x.label, `Source ${toNum(src.price)} is below the lower band (−${c.low_band_bps} bps). The adapter passes it through at once and emits price_below_band (D14), so liquidations run at this price. If the NAV fell, lower ref_price (one call; since D16 the new cap may not fall below the live source price); if not, check for a downward push.`);
      }
    }
    // D3: gaps between source records.
    const hist = [...(x.sourceHistory ?? [])].sort((u, v) => u.timestamp - v.timestamp);
    const res = a.sourceResolutionSecs ?? null;
    if (res && hist.length >= 2) {
      let worstGap = 0;
      for (let i = 1; i < hist.length; i++) worstGap = Math.max(worstGap, hist[i]!.timestamp - hist[i - 1]!.timestamp);
      if (worstGap > t.sourceGapResolutions * res) {
        add('warning', 'SOURCE_GAPS', x.label, `The source skipped records: the widest gap in its last ${hist.length} records is ${worstGap} s (resolution ${res} s). A source that stops updating ends in None after max_age_secs ${c.max_age_secs}. ${recovery}`);
      }
    }
    // D17: the hold is configured but the adapter has no NAV oracle: falls pass as in D16.
    if (c.nav && a.navOracle === null) {
      add('warning', 'NAV_CHECK_WITHOUT_FEED', x.label, 'The asset has a NAV check (D17) but the adapter has no NAV oracle: falls pass at once, as in D16.');
    }
    // D17: an answer above a source price below the ref is a fall held at the NAV line.
    if (c.nav && src && x.adapterPrice && x.adapterPrice.price > src.price && src.price < c.ref_price) {
      add('alert', 'PRICE_UNCONFIRMED', x.label, `The adapter answers ${toNum(x.adapterPrice.price)} while the source is at ${toNum(src.price)}: a fall below the NAV line not yet confirmed by two thirds of the last ${c.nav.confirm_secs} s of records (D17). A push down, or a real fall the NAV has not caught up with. See GOVERNANCE §3.9.`);
    }
    // D17: the governed ref against the NAV. The hold line is min(NAV, ref) × (1 − disagree).
    if (x.nav && c.mode === 'Guarded' && s.ledger.timestamp - x.nav.timestamp <= t.nav.navMaxAgeSecs && x.nav.value > 0) {
      const refUsd = toNum(c.ref_price);
      const gapBps = Math.round(((refUsd - x.nav.value) / x.nav.value) * 10_000);
      if (Math.abs(gapBps) > t.nav.warnBps) {
        const side = gapBps > 0 ? 'above the NAV: the cap sits higher than the NAV supports (B_max uses it); lower ref_price' : 'below the NAV: the cap may clamp honest prices; raise ref_price in steps';
        add(Math.abs(gapBps) > t.nav.alertBps ? 'alert' : 'warning', 'REF_NAV_GAP', x.label, `ref_price ${refUsd} vs NAV ${x.nav.value}: ${gapBps > 0 ? '+' : ''}${(gapBps / 100).toFixed(2)}%, ${side}.`);
      }
    }
    // D17 groundwork: the source against an independent NAV feed.
    if (x.nav !== undefined) {
      const cmp = compareToNav(src ? { value: toNum(src.price), timestamp: src.timestamp } : null, x.nav, s.ledger.timestamp, t.nav);
      if (x.nav === null) {
        add('warning', 'NAV_UNAVAILABLE', x.label, 'The NAV feed has no price for this asset: the source cannot be cross-checked.');
      } else if (cmp.verdict === 'nav_stale') {
        add('warning', 'NAV_STALE', x.label, `The NAV feed's price is ${cmp.navAgeSecs} s old (over ${t.nav.navMaxAgeSecs} s): the cross-check is off until it updates.`);
      } else if (cmp.verdict === 'warn' || cmp.verdict === 'alert') {
        const d = cmp.divergenceBps!;
        const side =
          d < 0
            ? 'The source is below the NAV: a downward push (D12) or an issuer event the NAV has not caught up with. The adapter passes it (D14); check volume (SUDDEN_DROP) and the issuer.'
            : 'The source is above the NAV: an upward push (the cap bounds it) or a NAV feed that lags a real move.';
        add(cmp.verdict === 'alert' ? 'alert' : 'warning', 'NAV_DIVERGENCE', x.label, `Source ${cmp.market} vs NAV ${cmp.nav} (${cmp.navAgeSecs} s old): ${d > 0 ? '+' : ''}${(d / 100).toFixed(2)}%. ${side}`);
      }
    }
    // g: a thin market, standing (not only on a drop). Thin trading makes
    // the oracle's price cheap to print and a liquidation hard to sell.
    if (x.market && x.market.recentVolumeUsd !== undefined) {
      const m = x.market;
      if (m.recentVolumeUsd! < t.thinRecentVolumeUsd || m.trades < t.thinMinTrades) {
        add('warning', 'THIN_MARKET', x.label, `Thin market: $${m.recentVolumeUsd!.toFixed(0)} traded in the last ${Math.round((m.recentSecs ?? 1800) / 60)} min (under $${t.thinRecentVolumeUsd}) and ${m.trades} trades in the last ${Math.round(m.windowSecs / 60)} min (minimum ${t.thinMinTrades}). A push is cheap and a liquidation hard to sell here. If it lasts, re-run the risk engine: its supply cap follows traded volume (risk config 1.6.0 supplyCap.volumeDays) and lowering it is a reserve change through the pool guard.`);
      }
    }
    // D12: a one-record fall, judged against the market's volume when known.
    if (hist.length >= 2) {
      const last = hist[hist.length - 1]!;
      const prev = hist[hist.length - 2]!;
      const dropBps = prev.price > 0n ? Math.round((1 - Number(last.price) / Number(prev.price)) * 10_000) : 0;
      if (dropBps >= t.suddenDropBps) {
        const what = `${toNum(prev.price)} → ${toNum(last.price)} (−${(dropBps / 100).toFixed(1)}% in one record, ${new Date(last.timestamp * 1000).toISOString()})`;
        const passes = 'The adapter passes a fall at once (D14), so liquidations run at this price.';
        const m = x.market;
        if (m && m.volumeUsd < t.thinVolumeUsd) {
          add('alert', 'DROP_ON_THIN_VOLUME', x.label, `${what} on $${m.volumeUsd.toFixed(0)} of trades in the last ${Math.round(m.windowSecs / 60)} min (${m.trades} trades, under $${t.thinVolumeUsd}): likely a push, not a market move. ${passes} If it is a push, the guardian can stop new borrowing (pool guard); the price itself cannot be held (D12).`);
        } else if (m) {
          add('warning', 'SUDDEN_DROP', x.label, `${what} on $${m.volumeUsd.toFixed(0)} of trades in the last ${Math.round(m.windowSecs / 60)} min: backed by volume, probably a real move. ${passes} If the NAV fell, lower ref_price.`);
        } else {
          add('alert', 'SUDDEN_DROP', x.label, `${what}; market volume ${m === null ? 'could not be read' : 'is not watched (AEGIS_MONITOR_MARKETS)'}, so a push cannot be told from a real fall. ${passes}`);
        }
      }
    }
    if (!x.adapterPrice) {
      add('alert', 'ADAPTER_PRICE_NONE', x.label, 'The adapter returns None: Blend reverts borrowing against this asset, withdrawing it as collateral, and liquidations (docs/INTERFACES.md §2).');
      return { ...base, state: state === 'in_band' ? 'no_price' : state };
    }
    const fallback = src !== null && src !== undefined && x.adapterPrice.timestamp !== src.timestamp;
    if (fallback) {
      add('warning', 'WINDOW_FALLBACK', x.label, `The adapter answers with the good price of ${new Date(x.adapterPrice.timestamp * 1000).toISOString()} instead of the latest source price (D11 window or D15 stored last good price).`);
    }
    if (s.ledger.timestamp - x.adapterPrice.timestamp > BLEND_MAX_PRICE_AGE_SECS) {
      add('alert', 'BLEND_WILL_REJECT', x.label, 'The price the adapter returns is over 24 h old: Blend rejects it (InvalidPrice #1210).');
    }
    return { ...base, state, windowFallback: fallback };
  });

  // --- Pool ---------------------------------------------------------------------
  let pool: StatusReport['pool'] = null;
  if (s.pool) {
    const p = s.pool;
    const statusName = POOL_STATUS_NAMES[p.status] ?? `unknown (${p.status})`;
    if (p.oracle !== a.id) add('alert', 'POOL_ORACLE_MISMATCH', 'pool', `The pool's oracle is ${p.oracle}, not the adapter ${a.id}: none of the adapter's bounds apply to this pool.`);
    if (p.status > 1) add(p.status >= 4 ? 'alert' : 'warning', 'POOL_NOT_ACTIVE', 'pool', `Pool status ${p.status} (${statusName}): borrowing is off${p.status >= 4 ? ', and so is supplying' : ''}.`);
    if (p.backstop && !p.backstop.thresholdMet) add('warning', 'BACKSTOP_BELOW_THRESHOLD', 'pool', 'The pool\'s backstop is below Blend\'s threshold ((blnd)^4 × usdc ≥ 1e25 whole units): the pool can be set on-ice.');
    checkTtl('pool', 'Pool instance', p.instanceLiveUntil);
    const configs = new Map(a.assets.map((x) => [x.asset, x.config]));
    const debt = p.reserves.find((r) => configs.get(r.asset)?.mode === 'Fixed' && r.lFactor > 0);
    const reserves: ReserveStatus[] = p.reserves.map((r) => {
      const cfg = configs.get(r.asset) ?? null;
      const capUnits = Number(r.supplyCap) / 10 ** r.decimals;
      const supplied = Number(r.totalSupply) / 10 ** r.decimals;
      if (!cfg) add('alert', 'RESERVE_NOT_CONFIGURED', r.label, `Reserve ${r.asset} has no adapter config: lastprice returns None and every pool call that prices it reverts (D3).`);
      let bMax: number | null = null;
      let bMaxLimit: number | null | undefined;
      const lim = s.guard?.limits?.[r.asset];
      if (s.guard?.limits !== undefined) {
        if (!lim?.limit) add('alert', 'RESERVE_NO_LIMIT', r.label, `The pool guard has no reserve limit for ${r.asset} (D18): this reserve was listed outside the guard (a change queued on the pool before the guard took over). Its first limit needs the guard's 7-day queue; until then its c_factor and supply_cap are bounded only by Blend's own 7-day reserve queue.`);
        else if (r.cFactor > lim.limit.maxCFactor || r.lFactor > lim.limit.maxLFactor || r.supplyCap > lim.limit.maxSupplyCap)
          add('alert', 'RESERVE_OVER_LIMIT', r.label, `The reserve is above its pool guard limit (c_factor ${r.cFactor / 1e7} vs ≤ ${lim.limit.maxCFactor / 1e7}, l_factor ${r.lFactor / 1e7} vs ≤ ${lim.limit.maxLFactor / 1e7}, supply_cap ${capUnits} vs ≤ ${Number(lim.limit.maxSupplyCap) / 10 ** r.decimals}): a change queued on the pool before a limit was tightened was applied. Queue a config within the limit (GOVERNANCE.md §3.10).`);
        if (lim?.queued) {
          const q = lim.queued.limit;
          const looser = !lim.limit || q.maxCFactor > lim.limit.maxCFactor || q.maxLFactor > lim.limit.maxLFactor || q.maxSupplyCap > lim.limit.maxSupplyCap;
          add(looser ? 'alert' : 'warning', 'RESERVE_LIMIT_QUEUED', r.label, `A ${looser ? 'looser ' : ''}reserve limit is queued on the pool guard (c_factor ≤ ${q.maxCFactor / 1e7}, l_factor ≤ ${q.maxLFactor / 1e7}, supply_cap ≤ ${Number(q.maxSupplyCap) / 10 ** r.decimals}), ETA ${at(lim.queued.eta)}.${looser ? ' It raises what the pool admin may set, and with it B_max. The guardian or the admin can cancel it (cancel_reserve_limit).' : ''}`);
        }
      }
      if (cfg && cfg.mode === 'Guarded') {
        if (r.lFactor > 0) add('warning', 'RWA_BORROWABLE', r.label, `l_factor is ${r.lFactor / 1e7}: the guarded asset can be borrowed. AegisFi recommends l_factor 0 for RWA collateral; once non-zero it can never be set back to 0.`);
        if (r.lFactor > 0 && r.enabled) add('warning', 'BORROWABLE_NOT_FIXED', r.label, `${r.label} is borrowable but not priced Fixed: a push down on its price raises what can be borrowed in it, so B_max is an exact bound on ${debt?.label ?? 'the Fixed'} debt only (D2).`);
        if (debt && configs.get(debt.asset)) {
          const debtPrice = configs.get(debt.asset)!.ref_price;
          const raw = maxBorrow({ supplyCap: (r.supplyCap * SCALAR_7) / 10n ** BigInt(r.decimals), capPrice: capPriceOf(cfg.ref_price, cfg.cap_bps), cFactor: r.cFactor, debtPrice, debtLFactor: debt.lFactor });
          bMax = Number(raw) / 1e7;
          add('info', 'B_MAX', r.label, `B_max = supply_cap ${capUnits} × cap price ${toNum(capPriceOf(cfg.ref_price, cfg.cap_bps))} × c_factor ${r.cFactor / 1e7}${debt.lFactor !== 1e7 ? ` × l_factor ${debt.lFactor / 1e7}` : ''} / ${toNum(debtPrice)} = ${bMax.toFixed(2)} ${debt.label}.`);
          if (lim?.limit) {
            const rawLim = maxBorrow({ supplyCap: (lim.limit.maxSupplyCap * SCALAR_7) / 10n ** BigInt(r.decimals), capPrice: capPriceOf(cfg.ref_price, cfg.cap_bps), cFactor: lim.limit.maxCFactor, debtPrice, debtLFactor: debt.lFactor });
            bMaxLimit = Number(rawLim) / 1e7;
          } else if (s.guard?.limits !== undefined) bMaxLimit = null;
        }
      }
      const used = r.supplyCap > 0n ? supplied / capUnits : null;
      if (used !== null && used >= t.supplyNearCapShare) add('info', 'SUPPLY_NEAR_CAP', r.label, `${(used * 100).toFixed(1)}% of supply_cap is used.`);
      if (!r.enabled) add('info', 'RESERVE_DISABLED', r.label, 'Reserve disabled: no new supply or borrowing; withdrawals, repayment and liquidations still work.');
      return { asset: r.asset, label: r.label, cFactor: r.cFactor / 1e7, lFactor: r.lFactor / 1e7, supplyCap: capUnits, totalSupply: supplied, supplyCapUsed: used, bMax, ...(bMaxLimit !== undefined ? { bMaxLimit } : {}) };
    });
    pool = { id: p.id, status: p.status, statusName, oracle: p.oracle, reserves, backstopThresholdMet: p.backstop?.thresholdMet ?? null };
  }

  // --- Pool guard ---------------------------------------------------------------
  const g = s.guard;
  // The guard's own TTL: no price read extends it. Archived, it cannot pause borrowing.
  if (g?.pendingAdmin) add('alert', 'GUARD_PENDING_ADMIN', 'pool-guard', `The pool guard's admin is proposed to move to ${g.pendingAdmin}; it takes effect when that address calls accept_admin, with no delay and no guardian veto (D16). Whoever is admin of the guard controls the pool. If this was not intended, the current admin can cancel it by proposing itself again (set_admin).`);
  if (g?.instanceLiveUntil !== undefined) checkTtl('pool-guard', 'Pool guard instance', g.instanceLiveUntil);
  if (g?.queuedPoolAdmin) {
    add('alert', 'POOL_ADMIN_QUEUED', 'pool-guard', `The pool's admin is queued to move to ${g.queuedPoolAdmin.address}, ETA ${at(g.queuedPoolAdmin.eta)}. After it the pool guard, and with it the guardian's stop, no longer controls this pool. The admin or the guardian can cancel it (cancel_pool_admin).`);
  }

  const worst = findings.some((f) => f.severity === 'alert') ? 'alert' : findings.some((f) => f.severity === 'warning') ? 'warning' : 'ok';
  return {
    schema: STATUS_REPORT_SCHEMA,
    schemaVersion: STATUS_REPORT_VERSION,
    generatedAt: now.toISOString(),
    network: s.network,
    ledger: s.ledger,
    adapter: {
      id: a.id,
      admin: a.admin,
      guardian: a.guardian,
      source: a.source,
      decimals: a.decimals,
      instanceTtlDays: ttlDays(a.instanceLiveUntil),
      codeTtlDays: ttlDays(a.codeLiveUntil),
      ...(a.navOracle !== undefined ? { navOracle: a.navOracle } : {}),
    },
    assets,
    pool,
    findings,
    verdict: worst,
  };
}

/** Plain-text summary for the terminal. */
export function statusSummary(r: StatusReport): string {
  const lines = [`AegisFi status on ${r.network}, ledger ${r.ledger.sequence} (${new Date(r.ledger.timestamp * 1000).toISOString()}): ${r.verdict.toUpperCase()}`];
  lines.push(`Adapter ${r.adapter.id}  admin ${r.adapter.admin}  guardian ${r.adapter.guardian}  TTL ${r.adapter.instanceTtlDays?.toFixed(1) ?? '?'} d${r.adapter.navOracle !== undefined ? `  NAV oracle ${r.adapter.navOracle ?? 'none'}` : ''}`);
  for (const x of r.assets) {
    lines.push(
      `  ${x.label.padEnd(8)} ${String(x.mode ?? '-').padEnd(7)} ref ${x.refPrice ?? '-'}  source ${x.sourcePrice ?? '-'}${x.sourceAgeSecs !== null ? ` (${x.sourceAgeSecs} s)` : ''}  → Blend ${x.adapterPrice ?? 'None'}  ${x.state}${x.windowFallback ? ' (window fallback)' : ''}${x.navCheck ? `  NAV check ${x.navCheck.disagreeBps} bps / ${x.navCheck.confirmSecs} s, NAV ${x.navPrice ?? '-'}` : ''}`,
    );
  }
  if (r.pool) {
    lines.push(`Pool ${r.pool.id}  status ${r.pool.status} (${r.pool.statusName})  oracle ${r.pool.oracle === r.adapter.id ? '= adapter' : r.pool.oracle}`);
    for (const res of r.pool.reserves) {
      lines.push(`  ${res.label.padEnd(8)} c ${res.cFactor}  l ${res.lFactor}  supply ${res.totalSupply} / cap ${res.supplyCap}${res.bMax !== null ? `  B_max ${res.bMax.toFixed(2)}` : ''}${res.bMaxLimit != null ? ` (guard limit ${res.bMaxLimit.toFixed(2)})` : ''}`);
    }
  }
  for (const f of r.findings) lines.push(`  [${f.severity}] ${f.code} (${f.subject}): ${f.message}`);
  return `${lines.join('\n')}\n`;
}
