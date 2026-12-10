import type { AssetClass, Finding, PlannedSetup, RedLine } from '@aegisfi/analyzer';
import type { CostSummary, PushCost } from './market.ts';

/**
 * 1.1.0 (audit fixes): adapter window, ref step, jump-risk cap, NAV checks. Additive only.
 * 1.2.0: `haircuts.hVol` gains the upper bound, kurtosis, normal z and t df; the
 * volatility source may be `observed_upper_bound`. Additive only.
 */
export const REPORT_SCHEMA_VERSION = '1.6.0';

/** User assumptions that are not in the risk card. */
export interface RiskAssumptions {
  /** Days a liquidation may take (T in h_vol = z × σ × √T). */
  liquidationDays: number;
  /** USDC the pool's lenders are expected to supply. */
  targetPoolSizeUsd: number;
  /** Overrides the card's planned setup, field by field. */
  plannedSetup?: Partial<PlannedSetup> | undefined;
  /** Daily volatility (fraction) to use instead of the card's estimate. */
  dailyVolatility?: number | undefined;
  /**
   * USD value of the pool's backstop. Needed when the issuer can freeze or
   * claw back: B_max is kept within backstop × jumpRisk.backstopMultiple.
   */
  backstopUsd?: number | undefined;
}

/**
 * - `RECOMMENDED`: parameters below; read the warnings.
 * - `NOT_ELIGIBLE`: this token cannot be collateral (red line or economics). No parameters.
 * - `NEEDS_INPUT`: a red line or price depends on an undeclared input. No parameters.
 */
export type ReportStatus = 'RECOMMENDED' | 'NOT_ELIGIBLE' | 'NEEDS_INPUT';

export interface ReportVerdict {
  status: ReportStatus;
  summary: string;
  reasons: string[];
}

/** One recommended value: human units, the value the contract stores, and why. */
export interface Recommendation<T = number> {
  value: T;
  onChain: string | number | boolean;
  unit: string;
  rationale: string;
}

/** Blend v2 `ReserveConfig` as passed to `queue_set_reserve` (ratios with 7 decimals, `index` is assigned by the pool). */
export interface ReserveConfigOnChain {
  index: number;
  decimals: number;
  c_factor: number;
  l_factor: number;
  util: number;
  max_util: number;
  r_base: number;
  r_one: number;
  r_two: number;
  r_three: number;
  reactivity: number;
  /** i128 in token base units, as a decimal string. */
  supply_cap: string;
  enabled: boolean;
}

/** AegisFi adapter `AssetConfig` (contracts/aegis-adapter). */
export interface AdapterAssetConfigOnChain {
  mode: 'Guarded' | 'Fixed';
  /** i128 in oracle decimals, as a decimal string. */
  ref_price: string;
  cap_bps: number;
  hard_band_bps: number;
  /** D11 (adapter 2): 10,000 = no lower band. */
  low_band_bps: number;
  /** D11: confirmation window, 0 = off. */
  window_secs: number;
  max_age_secs: number;
  /** D10: largest immediate set_ref_price step. */
  max_ref_step_bps: number;
  /** D13 (report 1.4.0): shortest time between two immediate set_ref_price steps. */
  min_ref_interval_secs: number;
}

export interface Recommendations {
  pool: {
    min_collateral: Recommendation;
  };
  rwaReserve: {
    c_factor: Recommendation;
    l_factor: Recommendation;
    supply_cap: Recommendation;
    /** Report 1.4.0: low on purpose; inert while l_factor = 0. */
    max_util: Recommendation;
    /** Complete config for `queue_set_reserve`; rate fields are inert (l_factor = 0). */
    config: ReserveConfigOnChain;
  };
  /** The borrowed asset (USDC). Only the fields this engine sizes; rates are out of scope. */
  debtReserve: {
    max_util: Recommendation;
    util: Recommendation;
  };
  adapter: {
    rwa: {
      ref_price: Recommendation;
      cap_bps: Recommendation;
      hard_band_bps: Recommendation;
      low_band_bps: Recommendation;
      window_secs: Recommendation;
      max_age_secs: Recommendation;
      max_ref_step_bps: Recommendation;
      min_ref_interval_secs: Recommendation;
      config: AdapterAssetConfigOnChain;
    };
    debt: {
      config: AdapterAssetConfigOnChain;
      rationale: string;
    };
  };
}

export interface HaircutBreakdown {
  hVol: {
    value: number;
    dailyVolatility: number;
    /** `observed_upper_bound` (1.2.0): the card's upper confidence bound on σ. */
    volatilitySource: 'override' | 'observed' | 'observed_upper_bound' | 'asset_class_floor';
    observedDailyVolatility: number | null;
    /** The card's upper confidence bound on daily σ (1.2.0); null for older cards. */
    observedUpperDailyVolatility: number | null;
    /** σ for the adapter's cap, low band and ref step: the point estimate (or override/floor) (1.2.0). */
    bandDailyVolatility: number;
    /** The card's excess kurtosis of hourly returns (1.2.0). */
    excessKurtosis: number | null;
    /** Normal one-sided z from the config (1.2.0). */
    zScoreNormal: number;
    /** z used for h_vol and the stress drop: the normal z, or wider for fat tails. */
    zScore: number;
    /** Degrees of freedom of the fat-tail t, null when none applied (1.2.0). */
    studentDf: number | null;
    liquidationDays: number;
  };
  hLiq: {
    value: number;
    liquidatedTokens: number;
    proceedsUsd: number;
    unsoldTokens: number;
    worstPriceUsd: number | null;
  };
  hIss: {
    value: number;
    freeze: number;
    clawback: number;
  };
  total: number;
  /** 1 − total, before rounding. */
  cFactorFromHaircuts: number;
  /** Highest c_factor at which pushing the price to the cap gains nothing at the stressed fair price. */
  cFactorManipulationLimit: number;
}

export interface SupplyCapAnalysis {
  /** Tokens, before rounding. `null` = no limit from that side. */
  candidates: {
    liquidity: number;
    poolSize: number | null;
    manipulation: number | null;
    /** B_max ≤ backstop × multiple, when the issuer can freeze or claw back. */
    jumpRisk: number | null;
    /** 1.6.0: at most `volumeDays` of the 7-day average traded volume; `null` = off. Optional in older reports. */
    volume?: number | null;
  };
  binding: 'liquidity' | 'pool_size' | 'manipulation' | 'jump_risk' | 'volume';
  tokens: number;
}

export interface ManipulationAnalysis {
  /** Assumption behind every number here: the oracle may read any single measured venue. */
  model: string;
  /** Fair-price drop assumed before the admin updates ref_price (z × σ × √refUpdateIntervalDays). */
  stressDrop: number;
  /** Fair-price drop below ref at which pushing to the cap starts to pay: 1 − (1 + cap) × c_factor. */
  breakEvenDrop: number;
  toCap: CostSummary & {
    /** What an attacker extracts by pushing the source to the cap at the stressed fair price (USD). */
    gainUsd: number;
    k: number;
    ruleHolds: boolean;
    /** The rule cost ≥ k × gain holds for fair-price drops up to this. */
    ruleHoldsUpToDrop: number;
  };
  toHardBand: CostSummary;
  cheapVenues: PushCost[];
  /** The same pool if Blend read the source directly (no adapter). */
  withoutAdapter: {
    multiple: number;
    targetUsd: number;
    cheapest: PushCost | null;
    allVenuesGrossUsd: number;
    maxBorrowUsd: number;
    gainUsd: number;
    ruleHolds: boolean;
  }[];
  /** Cost of pushing the source down. Drops pass the adapter at once (D14): one record is enough. */
  downward: { movePct: number; targetUsd: number; cheapest: PushCost | null; allVenuesNetUsd: number }[];
  /**
   * D12 (1.3.0), D14 (1.5.0): the downward counterpart of B_max, measured but not enforced.
   * Drops pass the adapter at once, so no band protects a borrower (safeHealthFactor = 1).
   * At every depth d (1% grid), the rule asks one net push to cost ≥ k × the most a
   * liquidator takes with Blend's lot sizing (src/downward.ts). Fails → DOWNWARD_UNBOUNDED.
   */
  downwardRule: {
    safeHealthFactor: number;
    incentive: number;
    k: number;
    /** The depth that limits most, with the cost and the gain at the recommended supply cap. */
    worst: { movePct: number; costUsd: number; gainUsd: number } | null;
    /** Supply cap (tokens) up to which the rule holds; null = no depth gains anything. */
    supplyCapWhereRuleHolds: number | null;
    points: { movePct: number; targetUsd: number; cheapest: PushCost | null; costUsd: number; gainUsd: number; ruleHolds: boolean }[];
    ruleHolds: boolean;
  };
  /** The adapter's confirmation window (D11). */
  window: { secs: number; lowBandPriceUsd: number; toLowBand: CostSummary };
}

export interface Analysis {
  prices: {
    refPriceUsd: number;
    refSource: 'reference_nav' | 'oracle' | 'market_mid';
    marketMidUsd: number | null;
    oraclePriceUsd: number | null;
    halfSpread: number;
    capPriceUsd: number;
    hardBandPriceUsd: number;
    oracleDecimals: number;
    sourceResolutionSecs: number;
    /** oracle / reference NAV − 1, when both exist. */
    navOracleDeviation: number | null;
  };
  haircuts: HaircutBreakdown;
  supplyCap: SupplyCapAnalysis;
  bounds: {
    /** B_max = supply_cap × cap price × c_factor (USDC fixed at 1, D2). */
    maxBorrowUsd: number;
    targetPoolSizeUsd: number;
    maxBorrowShareOfPool: number;
    /** Worst-case loss from an oracle attack: min(B_max, max_util × pool). */
    worstCaseLossUsd: number;
    /** Backstop and the share of B_max it covers after a freeze or clawback (null = no such power). */
    jumpRisk: { backstopUsd: number; coverage: number } | null;
  };
  manipulation: ManipulationAnalysis;
  venues: { id: string; kind: 'sdex' | 'amm'; bestBidUsd: number | null; bestAskUsd: number | null }[];
}

export interface RiskReport {
  schemaVersion: typeof REPORT_SCHEMA_VERSION;
  generatedAt: string;
  token: {
    asset: string | null;
    contractId: string | null;
    symbol: string | null;
    decimals: number | null;
    assetClass: AssetClass;
  };
  card: { schemaVersion: string; generatedAt: string; network: string; input: string };
  assumptions: {
    liquidationDays: number;
    targetPoolSizeUsd: number;
    plannedSetup: PlannedSetup;
    dailyVolatilityOverride: number | null;
    backstopUsd: number | null;
  };
  config: { version: string; source: string };
  verdict: ReportVerdict;
  redLines: RedLine[];
  /** Engine findings plus the card's warnings and liquidation findings. */
  findings: (Finding & { source: 'engine' | 'card' })[];
  analysis: Analysis | null;
  recommendations: Recommendations | null;
  notes: string[];
}
