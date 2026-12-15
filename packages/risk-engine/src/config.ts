/**
 * Risk engine coefficients. Every number the engine decides with lives in
 * `config/risk-config.json`; this module types and validates it.
 * Fractions are plain decimals (0.05 = 5%), bps are 1/10,000.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ASSET_CLASSES, type AssetClass } from '@aegisfi/analyzer';

export const DEFAULT_CONFIG_PATH = fileURLToPath(new URL('../config/risk-config.json', import.meta.url));

/** Blend v2 rejects prices older than this; the adapter's `max_age_secs` must stay below it. */
export const BLEND_MAX_PRICE_AGE_SECS = 86_400;
/** Source records the adapter reads for its confirmation window (`MAX_WINDOW_RECORDS`, D11). */
export const ADAPTER_WINDOW_RECORDS = 12;
/** Largest `max_ref_step_bps` the adapter accepts (`MAX_REF_STEP_BPS`, D10). */
export const ADAPTER_MAX_REF_STEP_BPS = 1_000;
/** Smallest `min_ref_interval_secs` the adapter accepts (`MIN_REF_INTERVAL_SECS`, D13). */
export const ADAPTER_MIN_REF_INTERVAL_SECS = 3_600;

export interface RiskConfig {
  version: string;
  haircuts: {
    /** One-sided z for h_vol and the stress drop (2.326 = 99%). */
    zScore: number;
    /** h_iss when the issuer can freeze (AUTH_REVOCABLE). */
    issuerFreeze: number;
    /** h_iss when the issuer can claw back (AUTH_CLAWBACK_ENABLED). */
    issuerClawback: number;
    /** Largest average slippage (= h_liq) allowed when liquidating the supply cap; sizes the cap. */
    maxLiquidationSlippage: number;
  };
  volatility: {
    /** Minimum daily volatility per asset class, used when the market shows less. */
    dailyFloor: Record<AssetClass, number>;
    /** Expected upward NAV drift per year (accrual), which the cap must leave room for. */
    annualDrift: Record<AssetClass, number>;
    /**
     * h_vol and the stress drop use the card's upper confidence bound on σ
     * (card 1.4.0) instead of the point estimate, so a thin sample costs
     * collateral value instead of passing as calm (config 1.2.0).
     */
    useUpperBound: boolean;
    /** Widen z for h_vol and the stress drop by a Student-t matched to the card's excess kurtosis. */
    fatTails: boolean;
    /** Fewest degrees of freedom for that t (> 4, where kurtosis is finite); bounds the widening. */
    minStudentDf: number;
    /** Share of hours with a trade below which VOLATILITY_SPARSE_DATA is reported. */
    sparseTradedHourShare: number;
  };
  cFactor: {
    /** Below this the token is not recommended as collateral at all. */
    min: number;
    max: number;
    /** c_factor is rounded down to this step. */
    step: number;
  };
  supplyCap: {
    /** Share of the cap assumed to be liquidated at once (1 = all of it, e.g. one whale or a crash). */
    liquidationShare: number;
    /** The cap is rounded down to this many significant digits. */
    significantDigits: number;
    /**
     * Thin-market limit (1.6.0): the cap is at most this many days of the
     * token's average traded volume (7-day average, tokens). A market that
     * thins lowers the recommendation. 0 = off.
     */
    volumeDays: number;
    /** Below this many trades in 7 days the volume is not read as a market (THIN_MARKET, cap from volume 0). */
    minTrades7d: number;
  };
  manipulation: {
    /** Rule: cost to manipulate ≥ k × what the manipulation can extract. */
    k: number;
    /** Extra margin kept between (1 + cap) × c_factor and the stressed fair price. */
    safetyMargin: number;
    /** A venue that can be pushed to the cap for less than this (gross USD) is flagged as cheap. */
    cheapVenueCostUsd: number;
    /** Source-price multiples for the "no adapter" comparison (YieldBlox moved ~100x). */
    comparisonMultiples: number[];
    /** Downward moves (%) whose cost is reported. */
    downwardMovesPct: number[];
    /** D12 cost grid: push depths every downwardGridBps down to downwardGridMaxBps. */
    downwardGridBps: number;
    downwardGridMaxBps: number;
  };
  /**
   * A freeze or clawback makes the RWA worth nothing to the pool at once, so
   * every USDC borrowed against it becomes bad debt. B_max must stay within
   * backstop × backstopMultiple when the issuer has either power.
   */
  jumpRisk: {
    backstopMultiple: number;
  };
  adapter: {
    /** How often the admin is expected to update ref_price; horizon for the cap and the stress drop. */
    refUpdateIntervalDays: number;
    capStepBps: number;
    minCapBps: number;
    maxCapBps: number;
    /** hard_band = max(minHardBandBps, cap × this), capped at maxHardBandBps. */
    hardBandCapMultiple: number;
    minHardBandBps: number;
    maxHardBandBps: number;
    /** max_age_secs = source resolution × this, within [minMaxAgeSecs, maxMaxAgeSecs]. */
    maxAgeResolutionMultiple: number;
    minMaxAgeSecs: number;
    maxMaxAgeSecs: number;
    /** Used when the card has no oracle quote. */
    defaultResolutionSecs: number;
    defaultOracleDecimals: number;
    /** Fixed price of the debt asset (USDC) in USD, decision D2. */
    debtAssetRefPrice: number;
    /** Confirmation window (D11), limited to ADAPTER_WINDOW_RECORDS × the source resolution. */
    windowSecs: number;
    /** low_band = this × (stress move + half spread), within [minLowBandBps, maxLowBandBps]. */
    lowBandMoveMultiple: number;
    minLowBandBps: number;
    maxLowBandBps: number;
    /** min_ref_interval_secs (D13): shortest time between two immediate ref steps. */
    minRefIntervalSecs: number;
    /** max_ref_step_bps = one update interval's stress move + drift, spread over the steps that
     * min_ref_interval_secs allows in it, within [minRefStepBps, maxRefStepBps]. */
    minRefStepBps: number;
    maxRefStepBps: number;
  };
  prices: {
    /** Oracle vs SDEX mid deviation that raises a warning. */
    maxOracleMarketDeviation: number;
    /** Asset classes whose ref_price must be the issuer's NAV (NEEDS_INPUT without it). */
    navRequiredClasses: AssetClass[];
    /** Oracle vs reference NAV deviation that raises a warning. */
    maxNavOracleDeviation: number;
    /** Oracle vs reference NAV deviation at which the NAV or the source must be checked first. */
    blockNavOracleDeviation: number;
  };
  debtReserve: {
    maxUtilFloor: number;
    maxUtilCeiling: number;
    maxUtilStep: number;
    /** Target utilization (util) as a share of max_util. */
    utilToMaxUtil: number;
    /** Highest util Blend accepts (0.9). */
    utilCeiling: number;
    /** A borrow share below maxUtilFloor × this is reported as small. */
    smallShareOfFloor: number;
  };
  /** Inert rate settings of the RWA reserve: with l_factor = 0 nobody can borrow it. They only have to pass Blend's validation. */
  rwaReserve: {
    util: number;
    maxUtil: number;
    rBase: number;
    rOne: number;
    rTwo: number;
    rThree: number;
    reactivity: number;
  };
  minCollateral: {
    /** Fixed cost of one liquidation (fees, selling, monitoring). */
    liquidationFixedCostUsd: number;
    /** Margin a liquidator needs on the position value. */
    liquidatorProfitRate: number;
    floorUsd: number;
  };
  /** Pool scan of existing Blend pools (`scan-pool`, config 1.3.0). */
  poolScan: {
    /** Oracle price multiples tried for the pump attack (YieldBlox moved ~100×). */
    pumpMultiples: number[];
    /** A price older than this is a warning (Blend itself rejects > 24 h). */
    staleWarnSecs: number;
    /** The supply cap "binds" only when it keeps at least this share of the needed collateral out. */
    capBindsMinShare: number;
    /** Backstop value below this (USD) is reported as empty. */
    backstopEmptyUsd: number;
    /** Backstop value / borrowed below this is reported as thin. */
    backstopMinCoverage: number;
    /** Share of the backstop queued for withdrawal that is reported. */
    maxQ4wShare: number;
    /** Assets with deep markets that are not analyzed (`native`, `CODE:ISSUER`), per network. */
    deepMarketAssets: { mainnet: string[]; testnet: string[] };
  };
  numerics: {
    /** Price step used to turn classic AMM curves into levels. */
    ammPriceStep: number;
    /** How far down an AMM curve is sampled (0.99 = to 1% of spot). */
    ammMaxMove: number;
  };
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

type Path = string;

/** Objects handed out by `obj` during one parse: the keys read from each, to report any key nobody read. */
interface Seen {
  path: Path;
  target: Record<string, unknown>;
  read: Set<string>;
}
let seen: Seen[] | null = null;

function obj(v: unknown, path: Path): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new ConfigError(`${path} must be an object`);
  const target = v as Record<string, unknown>;
  if (seen === null) return target;
  const entry: Seen = { path, target, read: new Set() };
  seen.push(entry);
  return new Proxy(target, {
    get(t, key, receiver) {
      if (typeof key === 'string') entry.read.add(key);
      return Reflect.get(t, key, receiver);
    },
  });
}

/** A key nobody read is a typo or a removed setting: silently ignoring it would run on a default the author did not intend. */
function rejectUnknownKeys(entries: Seen[]): void {
  for (const e of entries) {
    const unknown = Object.keys(e.target).filter((k) => !e.read.has(k));
    if (unknown.length > 0) throw new ConfigError(`${e.path} has unknown key(s): ${unknown.join(', ')}`);
  }
}

function num(o: Record<string, unknown>, key: string, path: Path, min: number, max: number, opts: { minExclusive?: boolean; integer?: boolean } = {}): number {
  const v = o[key];
  const p = `${path}.${key}`;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new ConfigError(`${p} must be a number`);
  if (opts.integer && !Number.isInteger(v)) throw new ConfigError(`${p} must be an integer`);
  if (opts.minExclusive ? v <= min : v < min) throw new ConfigError(`${p} must be ${opts.minExclusive ? '>' : '≥'} ${min}`);
  if (v > max) throw new ConfigError(`${p} must be ≤ ${max}`);
  return v;
}

function perClass(v: unknown, path: Path, max: number): Record<AssetClass, number> {
  const o = obj(v, path);
  const out = {} as Record<AssetClass, number>;
  for (const c of ASSET_CLASSES) out[c] = num(o, c, path, 0, max);
  return out;
}

function classList(v: unknown, path: Path): AssetClass[] {
  if (!Array.isArray(v)) throw new ConfigError(`${path} must be an array`);
  for (const x of v) {
    if (typeof x !== 'string' || !(ASSET_CLASSES as readonly string[]).includes(x)) throw new ConfigError(`${path} has an unknown asset class ${String(x)}`);
  }
  return v as AssetClass[];
}

function numList(v: unknown, path: Path, minExclusive: number): number[] {
  if (!Array.isArray(v) || v.length === 0) throw new ConfigError(`${path} must be a non-empty array`);
  return v.map((x, i) => {
    if (typeof x !== 'number' || !Number.isFinite(x) || x <= minExclusive) throw new ConfigError(`${path}[${i}] must be a number > ${minExclusive}`);
    return x;
  });
}

function strList(v: unknown, path: Path): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new ConfigError(`${path} must be an array of strings`);
  return v as string[];
}

function bool(o: Record<string, unknown>, key: string, path: Path): boolean {
  const v = o[key];
  if (typeof v !== 'boolean') throw new ConfigError(`${path}.${key} must be a boolean`);
  return v;
}

/** Validate a parsed config. Throws ConfigError with the offending path. */
export function parseRiskConfig(raw: unknown): RiskConfig {
  const entries: Seen[] = [];
  seen = entries;
  try {
    const config = parseKnownKeys(raw);
    rejectUnknownKeys(entries);
    return config;
  } finally {
    seen = null;
  }
}

function parseKnownKeys(raw: unknown): RiskConfig {
  const r = obj(raw, 'config');
  if (typeof r['version'] !== 'string') throw new ConfigError('config.version must be a string');

  const h = obj(r['haircuts'], 'haircuts');
  const vol = obj(r['volatility'], 'volatility');
  const cf = obj(r['cFactor'], 'cFactor');
  const sc = obj(r['supplyCap'], 'supplyCap');
  const m = obj(r['manipulation'], 'manipulation');
  const jr = obj(r['jumpRisk'], 'jumpRisk');
  const ad = obj(r['adapter'], 'adapter');
  const pr = obj(r['prices'], 'prices');
  const dr = obj(r['debtReserve'], 'debtReserve');
  const rr = obj(r['rwaReserve'], 'rwaReserve');
  const mc = obj(r['minCollateral'], 'minCollateral');
  const nu = obj(r['numerics'], 'numerics');
  const psc = obj(r['poolScan'], 'poolScan');

  // Cross-field checks. An empty push-cost grid would leave the D12 rule unmeasured, and a
  // price drop of 100% or more has no price to test.
  const gridStep = num(m, 'downwardGridBps', 'manipulation', 1, 10_000, { integer: true });
  const gridMax = num(m, 'downwardGridMaxBps', 'manipulation', 1, 9_999, { integer: true });
  if (gridStep > gridMax) throw new ConfigError('manipulation.downwardGridBps must be ≤ manipulation.downwardGridMaxBps (otherwise the downward grid is empty)');
  for (const [i, pct] of numList(m['downwardMovesPct'], 'manipulation.downwardMovesPct', 0).entries()) {
    if (pct >= 100) throw new ConfigError(`manipulation.downwardMovesPct[${i}] must be < 100 (a fall of 100% or more leaves no price)`);
  }
  const deep = obj(psc['deepMarketAssets'], 'poolScan.deepMarketAssets');

  const config: RiskConfig = {
    version: r['version'],
    haircuts: {
      zScore: num(h, 'zScore', 'haircuts', 0, 10, { minExclusive: true }),
      issuerFreeze: num(h, 'issuerFreeze', 'haircuts', 0, 1),
      issuerClawback: num(h, 'issuerClawback', 'haircuts', 0, 1),
      maxLiquidationSlippage: num(h, 'maxLiquidationSlippage', 'haircuts', 0, 1, { minExclusive: true }),
    },
    volatility: {
      dailyFloor: perClass(vol['dailyFloor'], 'volatility.dailyFloor', 1),
      annualDrift: perClass(vol['annualDrift'], 'volatility.annualDrift', 1),
      useUpperBound: bool(vol, 'useUpperBound', 'volatility'),
      fatTails: bool(vol, 'fatTails', 'volatility'),
      minStudentDf: num(vol, 'minStudentDf', 'volatility', 4, 1000, { minExclusive: true }),
      sparseTradedHourShare: num(vol, 'sparseTradedHourShare', 'volatility', 0, 1),
    },
    cFactor: {
      min: num(cf, 'min', 'cFactor', 0, 1, { minExclusive: true }),
      max: num(cf, 'max', 'cFactor', 0, 1, { minExclusive: true }),
      step: num(cf, 'step', 'cFactor', 0, 0.1, { minExclusive: true }),
    },
    supplyCap: {
      liquidationShare: num(sc, 'liquidationShare', 'supplyCap', 0, 1, { minExclusive: true }),
      significantDigits: num(sc, 'significantDigits', 'supplyCap', 1, 15, { integer: true }),
      // Required, never defaulted: a missing key must not switch the thin-market limit off. Write 0 to turn it off on purpose.
      volumeDays: num(sc, 'volumeDays', 'supplyCap', 0, 3650),
      minTrades7d: num(sc, 'minTrades7d', 'supplyCap', 0, 1e9, { integer: true }),
    },
    manipulation: {
      k: num(m, 'k', 'manipulation', 0, 1000, { minExclusive: true }),
      safetyMargin: num(m, 'safetyMargin', 'manipulation', 0, 0.5),
      cheapVenueCostUsd: num(m, 'cheapVenueCostUsd', 'manipulation', 0, 1e12),
      comparisonMultiples: numList(m['comparisonMultiples'], 'manipulation.comparisonMultiples', 1),
      downwardMovesPct: numList(m['downwardMovesPct'], 'manipulation.downwardMovesPct', 0),
      downwardGridBps: num(m, 'downwardGridBps', 'manipulation', 1, 10_000, { integer: true }),
      downwardGridMaxBps: num(m, 'downwardGridMaxBps', 'manipulation', 1, 9_999, { integer: true }),
    },
    jumpRisk: {
      backstopMultiple: num(jr, 'backstopMultiple', 'jumpRisk', 0, 100, { minExclusive: true }),
    },
    adapter: {
      refUpdateIntervalDays: num(ad, 'refUpdateIntervalDays', 'adapter', 0, 365, { minExclusive: true }),
      capStepBps: num(ad, 'capStepBps', 'adapter', 1, 10_000, { integer: true }),
      minCapBps: num(ad, 'minCapBps', 'adapter', 0, 100_000, { integer: true }),
      maxCapBps: num(ad, 'maxCapBps', 'adapter', 0, 100_000, { integer: true }),
      hardBandCapMultiple: num(ad, 'hardBandCapMultiple', 'adapter', 1, 1000),
      minHardBandBps: num(ad, 'minHardBandBps', 'adapter', 0, 10_000_000, { integer: true }),
      maxHardBandBps: num(ad, 'maxHardBandBps', 'adapter', 0, 10_000_000, { integer: true }),
      maxAgeResolutionMultiple: num(ad, 'maxAgeResolutionMultiple', 'adapter', 0, 1000, { minExclusive: true }),
      minMaxAgeSecs: num(ad, 'minMaxAgeSecs', 'adapter', 1, BLEND_MAX_PRICE_AGE_SECS - 1, { integer: true }),
      maxMaxAgeSecs: num(ad, 'maxMaxAgeSecs', 'adapter', 1, BLEND_MAX_PRICE_AGE_SECS - 1, { integer: true }),
      defaultResolutionSecs: num(ad, 'defaultResolutionSecs', 'adapter', 1, BLEND_MAX_PRICE_AGE_SECS, { integer: true }),
      defaultOracleDecimals: num(ad, 'defaultOracleDecimals', 'adapter', 0, 18, { integer: true }),
      // D2: the debt asset (USDC) is a fixed-price asset worth one dollar; anything far from 1 is a typo that would misprice every borrow.
      debtAssetRefPrice: num(ad, 'debtAssetRefPrice', 'adapter', 0.95, 1.05),
      windowSecs: num(ad, 'windowSecs', 'adapter', 0, BLEND_MAX_PRICE_AGE_SECS - 1, { integer: true }),
      lowBandMoveMultiple: num(ad, 'lowBandMoveMultiple', 'adapter', 0, 1000, { minExclusive: true }),
      minLowBandBps: num(ad, 'minLowBandBps', 'adapter', 0, 10_000, { integer: true }),
      maxLowBandBps: num(ad, 'maxLowBandBps', 'adapter', 0, 10_000, { integer: true }),
      minRefIntervalSecs: num(ad, 'minRefIntervalSecs', 'adapter', ADAPTER_MIN_REF_INTERVAL_SECS, 30 * 86_400, { integer: true }),
      minRefStepBps: num(ad, 'minRefStepBps', 'adapter', 0, ADAPTER_MAX_REF_STEP_BPS, { integer: true }),
      maxRefStepBps: num(ad, 'maxRefStepBps', 'adapter', 0, ADAPTER_MAX_REF_STEP_BPS, { integer: true }),
    },
    prices: {
      maxOracleMarketDeviation: num(pr, 'maxOracleMarketDeviation', 'prices', 0, 1),
      navRequiredClasses: classList(pr['navRequiredClasses'], 'prices.navRequiredClasses'),
      maxNavOracleDeviation: num(pr, 'maxNavOracleDeviation', 'prices', 0, 1),
      blockNavOracleDeviation: num(pr, 'blockNavOracleDeviation', 'prices', 0, 10, { minExclusive: true }),
    },
    debtReserve: {
      maxUtilFloor: num(dr, 'maxUtilFloor', 'debtReserve', 0, 1, { minExclusive: true }),
      maxUtilCeiling: num(dr, 'maxUtilCeiling', 'debtReserve', 0, 1, { minExclusive: true }),
      maxUtilStep: num(dr, 'maxUtilStep', 'debtReserve', 0, 0.5, { minExclusive: true }),
      utilToMaxUtil: num(dr, 'utilToMaxUtil', 'debtReserve', 0, 1, { minExclusive: true }),
      utilCeiling: num(dr, 'utilCeiling', 'debtReserve', 0, 0.9, { minExclusive: true }),
      smallShareOfFloor: num(dr, 'smallShareOfFloor', 'debtReserve', 0, 1, { minExclusive: true }),
    },
    rwaReserve: {
      util: num(rr, 'util', 'rwaReserve', 0, 0.9),
      maxUtil: num(rr, 'maxUtil', 'rwaReserve', 0, 1),
      rBase: num(rr, 'rBase', 'rwaReserve', 0.0001, 1),
      rOne: num(rr, 'rOne', 'rwaReserve', 0, 100),
      rTwo: num(rr, 'rTwo', 'rwaReserve', 0, 100),
      rThree: num(rr, 'rThree', 'rwaReserve', 0, 100),
      reactivity: num(rr, 'reactivity', 'rwaReserve', 0, 0.0001),
    },
    minCollateral: {
      liquidationFixedCostUsd: num(mc, 'liquidationFixedCostUsd', 'minCollateral', 0, 1e9),
      liquidatorProfitRate: num(mc, 'liquidatorProfitRate', 'minCollateral', 0, 1, { minExclusive: true }),
      floorUsd: num(mc, 'floorUsd', 'minCollateral', 0, 1e12),
    },
    poolScan: {
      pumpMultiples: numList(psc['pumpMultiples'], 'poolScan.pumpMultiples', 1),
      staleWarnSecs: num(psc, 'staleWarnSecs', 'poolScan', 1, BLEND_MAX_PRICE_AGE_SECS, { integer: true }),
      capBindsMinShare: num(psc, 'capBindsMinShare', 'poolScan', 0, 1),
      backstopEmptyUsd: num(psc, 'backstopEmptyUsd', 'poolScan', 0, 1e12),
      backstopMinCoverage: num(psc, 'backstopMinCoverage', 'poolScan', 0, 10),
      maxQ4wShare: num(psc, 'maxQ4wShare', 'poolScan', 0, 1),
      deepMarketAssets: { mainnet: strList(deep['mainnet'], 'poolScan.deepMarketAssets.mainnet'), testnet: strList(deep['testnet'], 'poolScan.deepMarketAssets.testnet') },
    },
    numerics: {
      ammPriceStep: num(nu, 'ammPriceStep', 'numerics', 0, 0.1, { minExclusive: true }),
      ammMaxMove: num(nu, 'ammMaxMove', 'numerics', 0, 1, { minExclusive: true }),
    },
  };

  if (config.poolScan.pumpMultiples.some((m, i, all) => i > 0 && m <= all[i - 1]!)) throw new ConfigError('poolScan.pumpMultiples must be ascending');
  // Cross-field rules (Blend and adapter validation, see docs/INTERFACES.md §4.2 and §15.1).
  const a = config.adapter;
  if (config.cFactor.min > config.cFactor.max) throw new ConfigError('cFactor.min must be ≤ cFactor.max');
  if (a.minCapBps > a.maxCapBps) throw new ConfigError('adapter.minCapBps must be ≤ adapter.maxCapBps');
  if (a.minHardBandBps < a.maxCapBps) throw new ConfigError('adapter.minHardBandBps must be ≥ adapter.maxCapBps (the adapter needs cap ≤ hard band)');
  if (a.minHardBandBps > a.maxHardBandBps) throw new ConfigError('adapter.minHardBandBps must be ≤ adapter.maxHardBandBps');
  if (a.minMaxAgeSecs > a.maxMaxAgeSecs) throw new ConfigError('adapter.minMaxAgeSecs must be ≤ adapter.maxMaxAgeSecs');
  if (a.minLowBandBps > a.maxLowBandBps) throw new ConfigError('adapter.minLowBandBps must be ≤ adapter.maxLowBandBps');
  if (a.minRefStepBps > a.maxRefStepBps) throw new ConfigError('adapter.minRefStepBps must be ≤ adapter.maxRefStepBps');
  if (config.prices.maxNavOracleDeviation > config.prices.blockNavOracleDeviation) {
    throw new ConfigError('prices.maxNavOracleDeviation must be ≤ prices.blockNavOracleDeviation');
  }
  const d = config.debtReserve;
  if (d.maxUtilFloor > d.maxUtilCeiling) throw new ConfigError('debtReserve.maxUtilFloor must be ≤ debtReserve.maxUtilCeiling');
  const rw = config.rwaReserve;
  if (rw.maxUtil <= rw.util) throw new ConfigError('rwaReserve.maxUtil must be > rwaReserve.util (Blend)');
  if (rw.rBase >= 1) throw new ConfigError('rwaReserve.rBase must be < 1 (Blend)');
  if (!(rw.rOne <= rw.rTwo && rw.rTwo <= rw.rThree)) throw new ConfigError('rwaReserve needs rOne ≤ rTwo ≤ rThree (Blend)');
  return config;
}

/** Read and validate a config file (default: the package's `config/risk-config.json`). */
export function loadRiskConfig(path: string = DEFAULT_CONFIG_PATH): RiskConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new ConfigError(`Cannot read config ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return parseRiskConfig(raw);
}
