/**
 * Screen 2: the user's edits on top of the risk engine's recommendation.
 * Every edit is re-checked with the same validators the contracts run
 * (risk-engine `reserveConfigErrors` / `adapterConfigErrors`), and the
 * bound B_max = supply_cap × cap price × c_factor is recomputed.
 */
import { adapterConfigErrors, reserveConfigErrors, type ReserveConfigOnChain, type RiskReport } from '@aegisfi/risk-engine';
import { USDC_RESERVE_BASE } from '@aegisfi/testnet-scripts';
import { BadRequest } from './errors.ts';
import { asRecord } from './schemas.ts';

/** Editable fields, in human units. Missing = keep the recommendation. */
export interface Edits {
  cFactor?: number;
  supplyCapTokens?: number;
  util?: number;
  maxUtil?: number;
  minCollateralUsd?: number;
  capBps?: number;
  hardBandBps?: number;
  lowBandBps?: number;
  windowSecs?: number;
  maxAgeSecs?: number;
  maxRefStepBps?: number;
}

export const EDIT_KEYS = ['cFactor', 'supplyCapTokens', 'util', 'maxUtil', 'minCollateralUsd', 'capBps', 'hardBandBps', 'lowBandBps', 'windowSecs', 'maxAgeSecs', 'maxRefStepBps'] as const;
const ADAPTER_EDITS = ['capBps', 'hardBandBps', 'lowBandBps', 'windowSecs', 'maxAgeSecs', 'maxRefStepBps'] as const;

export interface Derived {
  refPriceUsd: number;
  capPriceUsd: number;
  hardBandPriceUsd: number;
  /** Lower alert line (D14): below it a price passes at once and the adapter emits price_below_band; null when low_band_bps is 10,000. */
  lowBandPriceUsd: number | null;
  /** supply_cap × cap price × c_factor (USDC is Fixed at 1, l_factor 1). */
  maxBorrowUsd: number;
  maxBorrowShareOfPool: number;
  /** An oracle attack loses at most min(B_max, max_util × pool). */
  worstCaseLossUsd: number;
  /** Highest c_factor at which pushing to the cap gains nothing, for the chosen cap. */
  cFactorManipulationLimit: number;
}

export interface Applied {
  report: RiskReport;
  edits: Edits;
  errors: string[];
  warnings: string[];
  /** Keys whose value differs from the recommendation. */
  changed: (typeof EDIT_KEYS)[number][];
  derived: Derived;
  usdcReserve: ReserveConfigOnChain;
}

export function parseEdits(raw: unknown): Edits {
  const r = asRecord(raw);
  const out: Edits = {};
  for (const k of EDIT_KEYS) {
    const v = r[k];
    if (v === undefined || v === null || v === '') continue;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new BadRequest(`${k} must be a number`);
    out[k] = n;
  }
  return out;
}

const ratio7 = (x: number) => Math.round(x * 1e7);

/** The USDC reserve the wallet flow will create: fixed testnet base plus the engine's util/max_util. */
export function usdcReserveOf(report: RiskReport): ReserveConfigOnChain {
  const rec = report.recommendations!;
  return {
    index: 0,
    decimals: USDC_RESERVE_BASE.decimals,
    c_factor: USDC_RESERVE_BASE.c_factor,
    l_factor: USDC_RESERVE_BASE.l_factor,
    util: rec.debtReserve.util.onChain as number,
    max_util: rec.debtReserve.max_util.onChain as number,
    r_base: USDC_RESERVE_BASE.r_base,
    r_one: USDC_RESERVE_BASE.r_one,
    r_two: USDC_RESERVE_BASE.r_two,
    r_three: USDC_RESERVE_BASE.r_three,
    reactivity: USDC_RESERVE_BASE.reactivity,
    supply_cap: USDC_RESERVE_BASE.supply_cap.toString(),
    enabled: USDC_RESERVE_BASE.enabled,
  };
}

export function applyEdits(source: RiskReport, edits: Edits): Applied {
  if (source.verdict.status !== 'RECOMMENDED' || !source.recommendations || !source.analysis) {
    throw new BadRequest(`the risk engine gave no parameters (${source.verdict.status})`);
  }
  const report = structuredClone(source);
  const rec = report.recommendations!;
  const analysis = report.analysis!;
  const recommended = source.recommendations!;
  const errors: string[] = [];
  const warnings: string[] = [];
  const changed: Applied['changed'] = [];
  const decimals = rec.rwaReserve.config.decimals;
  const oracleDecimals = analysis.prices.oracleDecimals;

  const rwa = rec.rwaReserve.config;
  const ad = rec.adapter.rwa.config;
  if (edits.cFactor !== undefined) {
    if (!(edits.cFactor > 0 && edits.cFactor <= 1)) errors.push('c_factor must be in (0, 1]');
    rwa.c_factor = ratio7(edits.cFactor);
    rec.rwaReserve.c_factor.value = rwa.c_factor / 1e7;
    rec.rwaReserve.c_factor.onChain = rwa.c_factor;
  }
  if (edits.supplyCapTokens !== undefined) {
    if (!(edits.supplyCapTokens >= 1 && edits.supplyCapTokens <= 1e15)) errors.push('supply cap must be between 1 and 1e15 tokens');
    else {
      rwa.supply_cap = (BigInt(Math.round(edits.supplyCapTokens)) * 10n ** BigInt(decimals)).toString();
      rec.rwaReserve.supply_cap.value = Math.round(edits.supplyCapTokens);
      rec.rwaReserve.supply_cap.onChain = rwa.supply_cap;
    }
  }
  if (edits.util !== undefined) {
    rec.debtReserve.util.value = edits.util;
    rec.debtReserve.util.onChain = ratio7(edits.util);
  }
  if (edits.maxUtil !== undefined) {
    rec.debtReserve.max_util.value = edits.maxUtil;
    rec.debtReserve.max_util.onChain = ratio7(edits.maxUtil);
  }
  if (edits.minCollateralUsd !== undefined) {
    if (!(edits.minCollateralUsd >= 0 && edits.minCollateralUsd <= 1e12)) errors.push('min_collateral must be between 0 and 1e12 USD');
    else if (!(Number.isInteger(oracleDecimals) && oracleDecimals >= 2 && oracleDecimals <= 18)) errors.push(`min_collateral cannot be expressed with ${oracleDecimals} oracle decimals`);
    else {
      rec.pool.min_collateral.value = edits.minCollateralUsd;
      rec.pool.min_collateral.onChain = (BigInt(Math.round(edits.minCollateralUsd * 100)) * 10n ** BigInt(oracleDecimals - 2)).toString();
    }
  }
  for (const [key, field, max] of [
    ['capBps', 'cap_bps', 1_000_000],
    ['hardBandBps', 'hard_band_bps', 1_000_000],
    ['lowBandBps', 'low_band_bps', 10_000],
    ['windowSecs', 'window_secs', 86_399],
    ['maxAgeSecs', 'max_age_secs', 86_399],
    ['maxRefStepBps', 'max_ref_step_bps', 1_000],
  ] as const) {
    const v = edits[key];
    if (v === undefined) continue;
    if (!(Number.isInteger(v) && v >= 0 && v <= max)) {
      errors.push(`${field} must be a whole number between 0 and ${max}`);
      continue;
    }
    ad[field] = v;
    rec.adapter.rwa[field].value = v;
    rec.adapter.rwa[field].onChain = v;
  }

  for (const k of EDIT_KEYS) {
    const before = editValueOf(recommended, source, k);
    const after = editValueOf(rec, report, k);
    if (Math.abs(before - after) > 1e-12) changed.push(k);
  }

  const usdcReserve = usdcReserveOf(report);
  errors.push(...reserveConfigErrors(rwa).map((e) => `RWA reserve: ${e}`));
  errors.push(...reserveConfigErrors(usdcReserve).map((e) => `USDC reserve: ${e}`));
  errors.push(...adapterConfigErrors(ad).map((e) => `Adapter: ${e}`));
  if (rwa.l_factor !== 0) errors.push('RWA reserve: l_factor must stay 0 (it cannot be lowered to 0 later)');

  // Derived prices and the bound, exactly as the adapter computes the cap.
  const ref = BigInt(ad.ref_price);
  const unit = 10 ** oracleDecimals;
  const capPrice = Number((ref * BigInt(10_000 + ad.cap_bps)) / 10_000n) / unit;
  const bandPrice = Number((ref * BigInt(10_000 + ad.hard_band_bps)) / 10_000n) / unit;
  const lowPrice = ad.low_band_bps < 10_000 ? Number((ref * BigInt(10_000 - Math.min(ad.low_band_bps, 10_000))) / 10_000n) / unit : null;
  const capTokens = Number(BigInt(rwa.supply_cap)) / 10 ** decimals;
  const c = rwa.c_factor / 1e7;
  const pool = report.assumptions.targetPoolSizeUsd;
  const maxBorrow = capTokens * capPrice * c;
  const maxUtil = (rec.debtReserve.max_util.onChain as number) / 1e7;
  const recCap = recommended.adapter.rwa.config.cap_bps;
  const limit = (analysis.haircuts.cFactorManipulationLimit * (1 + recCap / 10_000)) / (1 + ad.cap_bps / 10_000);
  const derived: Derived = {
    refPriceUsd: Number(ref) / unit,
    capPriceUsd: capPrice,
    hardBandPriceUsd: bandPrice,
    lowBandPriceUsd: lowPrice,
    maxBorrowUsd: maxBorrow,
    maxBorrowShareOfPool: maxBorrow / pool,
    worstCaseLossUsd: Math.min(maxBorrow, maxUtil * pool),
    cFactorManipulationLimit: limit,
  };
  analysis.prices.capPriceUsd = capPrice;
  analysis.prices.hardBandPriceUsd = bandPrice;
  analysis.bounds.maxBorrowUsd = maxBorrow;
  analysis.bounds.maxBorrowShareOfPool = maxBorrow / pool;
  analysis.bounds.worstCaseLossUsd = derived.worstCaseLossUsd;

  // Warnings: what an edit gives up compared with the recommendation.
  if (c > limit + 1e-9) warnings.push(`c_factor ${c} is above ${limit.toFixed(3)}: pushing the price to the cap could pay for an attacker.`);
  else if (changed.includes('cFactor') && c > recommended.rwaReserve.c_factor.value) warnings.push(`c_factor is above the recommended ${recommended.rwaReserve.c_factor.value}: less haircut for volatility, liquidation slippage and issuer powers.`);
  if (capTokens > recommended.rwaReserve.supply_cap.value) warnings.push(`Supply cap is above the recommended ${recommended.rwaReserve.supply_cap.value.toLocaleString('en-US')}: more collateral than the market can absorb in a liquidation, and a larger B_max.`);
  if (maxBorrow > maxUtil * pool) warnings.push('B_max is larger than what max_util lets borrowers take: max_util is now the binding limit on an oracle attack.');
  if (ad.cap_bps > recCap) warnings.push(`Cap ${ad.cap_bps / 100}% is wider than the recommended ${recCap / 100}%: a manipulated price can count for more.`);
  if (ad.hard_band_bps > recommended.adapter.rwa.config.hard_band_bps) warnings.push('A wider hard band lets larger jumps through (capped) instead of halting the pool.');
  const recAd = recommended.adapter.rwa.config;
  if (ad.window_secs === 0 && recAd.window_secs > 0) {
    warnings.push('Confirmation window off (window_secs 0): a push above the hard band halts the pool at once (D1), so a borrower can block their own liquidation by pumping the source.');
  } else if (ad.window_secs > 0 && ad.window_secs < recAd.window_secs) {
    warnings.push(`window_secs ${ad.window_secs} is shorter than the recommended ${recAd.window_secs}: a pump above the hard band halts the pool sooner.`);
  }
  if (ad.low_band_bps > recAd.low_band_bps) warnings.push(`low_band_bps ${ad.low_band_bps} is wider than the recommended ${recAd.low_band_bps}: the monitor hears about a drop later (prices below it pass either way, D14).`);
  if (ad.max_ref_step_bps > recAd.max_ref_step_bps) warnings.push(`max_ref_step_bps ${ad.max_ref_step_bps} is above the recommended ${recAd.max_ref_step_bps}: the ref updater can move ref_price further per step without the timelock.`);
  if (ad.max_age_secs > recommended.adapter.rwa.config.max_age_secs) warnings.push(`max_age_secs ${ad.max_age_secs} is longer than the recommended ${recommended.adapter.rwa.config.max_age_secs}: stale prices are accepted for longer.`);
  if (rec.pool.min_collateral.value < recommended.pool.min_collateral.value) warnings.push('min_collateral below the recommendation: small positions may cost more to liquidate than they are worth.');
  if (changed.some((k) => (ADAPTER_EDITS as readonly string[]).includes(k))) {
    warnings.push('Adapter settings are applied on chain by the adapter admin (2-of-3 multisig) through queue_asset_config and a 7-day timelock (D10), not by the pool deployment in step 4.');
  }

  return { report, edits, errors, warnings, changed, derived, usdcReserve };
}

function editValueOf(rec: NonNullable<RiskReport['recommendations']>, report: RiskReport, k: (typeof EDIT_KEYS)[number]): number {
  switch (k) {
    case 'cFactor':
      return rec.rwaReserve.config.c_factor / 1e7;
    case 'supplyCapTokens':
      return Number(BigInt(rec.rwaReserve.config.supply_cap)) / 10 ** rec.rwaReserve.config.decimals;
    case 'util':
      return (rec.debtReserve.util.onChain as number) / 1e7;
    case 'maxUtil':
      return (rec.debtReserve.max_util.onChain as number) / 1e7;
    case 'minCollateralUsd':
      return Number(BigInt(rec.pool.min_collateral.onChain as string)) / 10 ** report.analysis!.prices.oracleDecimals;
    case 'capBps':
      return rec.adapter.rwa.config.cap_bps;
    case 'hardBandBps':
      return rec.adapter.rwa.config.hard_band_bps;
    case 'lowBandBps':
      return rec.adapter.rwa.config.low_band_bps;
    case 'windowSecs':
      return rec.adapter.rwa.config.window_secs;
    case 'maxAgeSecs':
      return rec.adapter.rwa.config.max_age_secs;
    case 'maxRefStepBps':
      return rec.adapter.rwa.config.max_ref_step_bps;
  }
}
