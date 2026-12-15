/**
 * Simulator inputs: `config/sim-config.json` (portfolio, backstop, scenario
 * knobs) plus the analyzer risk card (market depth) and the risk engine's
 * report (the pool and adapter parameters being stress-tested).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildVenues, costToPushDown, costToPushUp, liquidationLadder, loadRiskConfig, parseRiskCard, type RiskConfig, type UsdLevel } from '@aegisfi/risk-engine';
import { MIN_REF_INTERVAL_SECS, validateConfig, type AssetConfig } from './adapter.ts';
import { syntheticPortfolio, type PoolParams } from './model.ts';
import type { SimContext, YieldBloxInput } from './scenarios.ts';

export const DEFAULT_SIM_CONFIG_PATH = fileURLToPath(new URL('../config/sim-config.json', import.meta.url));

export class SimConfigError extends Error {
  override name = 'SimConfigError';
}

export interface SimConfig {
  inputs: { card: string; riskReport: string };
  portfolio: { positions: number; minHealthFactor: number; maxHealthFactor: number; collateralTokensPerPosition: number };
  liquidation: { liquidatorMarginRate: number };
  backstop: { blnd: number; usdc: number; blndPriceUsd: number };
  scenarios: {
    priceDropsPct: number[];
    staleOracle: { hours: number; marketDropPct: number };
    pumpMultiples: number[];
    liquidityCut: { cutPct: number; marketDropsPct: number[] };
    /** holdHours: how long the attacker keeps the push, for the halt timeline. */
    breakerAttack: { marketDropPct: number; pushMultiple: number; holdHours: number };
    /** D15: an honest drop, then the source held above the hard band for `hours`. */
    holdAboveBand: { marketDropPct: number; pushMultiple: number; hours: number };
    downwardPush: { pushDownPct: number; heldRecords: number[] };
    navMove: { dropPct: number; risePct: number };
    /** D13: NAV accrues for `days`, then falls `dropPct` in one day while the ref updater steps ref_price. */
    navDrift: { days: number; dailyGrowthPct: number; dropPct: number };
    crash: { dropPct: number; hours: number };
    interest: { borrowAprPct: number; navAprPct: number; days: number[] };
    auction: { dropsPct: number[]; ledgerSecs: number };
    cascade: { dropPct: number; maxRounds: number; depthFactor: number };
    backstopStress: { blndDropsPct: number[] };
    /** D16: the source held at the hard band edge while the market falls. */
    holdInBand: { marketDropsPct: number[] };
    /** D16: one record pushed down and poked, then the source held above the band. */
    dipThenPin: { dipPct: number; pushMultiple: number; hours: number };
    /** D17 scenarios: the NAV check's parameters and the moves tested. */
    navConfirm: { disagreeBps: number; confirmSecs: number; navMaxAgeSecs: number; pushDownPct: number; fallPct: number };
    /** D19: a source outage of `hours` while the market falls; standby `fallbackSecs`. */
    sourceOutage: { hours: number; marketDropPct: number; fallbackSecs: number };
  };
  yieldblox: YieldBloxInput;
}

type Obj = Record<string, unknown>;

function obj(v: unknown, path: string): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SimConfigError(`${path} must be an object`);
  return v as Obj;
}

function num(o: Obj, key: string, path: string, min: number, max: number, opts: { minExclusive?: boolean; integer?: boolean } = {}): number {
  const v = o[key];
  const where = `${path}.${key}`;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new SimConfigError(`${where} must be a finite number`);
  if (opts.integer && !Number.isInteger(v)) throw new SimConfigError(`${where} must be an integer`);
  if (opts.minExclusive ? !(v > min) : !(v >= min)) throw new SimConfigError(`${where} must be ${opts.minExclusive ? '>' : '>='} ${min}`);
  if (!(v <= max)) throw new SimConfigError(`${where} must be <= ${max}`);
  return v;
}

function str(o: Obj, key: string, path: string): string {
  const v = o[key];
  if (typeof v !== 'string' || v === '') throw new SimConfigError(`${path}.${key} must be a non-empty string`);
  return v;
}

function numList(o: Obj, key: string, path: string, min: number, max: number): number[] {
  const v = o[key];
  if (!Array.isArray(v) || v.length === 0) throw new SimConfigError(`${path}.${key} must be a non-empty array`);
  return v.map((_, i) => num(v as unknown as Obj, String(i), `${path}.${key}`, min, max, { minExclusive: true }));
}

export function parseSimConfig(raw: unknown): SimConfig {
  const r = obj(raw, 'config');
  const inputs = obj(r['inputs'], 'inputs');
  const p = obj(r['portfolio'], 'portfolio');
  const l = obj(r['liquidation'], 'liquidation');
  const b = obj(r['backstop'], 'backstop');
  const s = obj(r['scenarios'], 'scenarios');
  const stale = obj(s['staleOracle'], 'scenarios.staleOracle');
  const cut = obj(s['liquidityCut'], 'scenarios.liquidityCut');
  const ba = obj(s['breakerAttack'], 'scenarios.breakerAttack');
  const hb = obj(s['holdAboveBand'] ?? { marketDropPct: 8, pushMultiple: 2, hours: 3 }, 'scenarios.holdAboveBand');
  const dp = obj(s['downwardPush'], 'scenarios.downwardPush');
  const nm = obj(s['navMove'], 'scenarios.navMove');
  const nd = obj(s['navDrift'], 'scenarios.navDrift');
  const cr = obj(s['crash'] ?? { dropPct: 25, hours: 24 }, 'scenarios.crash');
  const ia = obj(s['interest'], 'scenarios.interest');
  const au = obj(s['auction'], 'scenarios.auction');
  const ca = obj(s['cascade'], 'scenarios.cascade');
  const bs = obj(s['backstopStress'], 'scenarios.backstopStress');
  const ib = obj(s['holdInBand'] ?? { marketDropsPct: [8, 15, 25, 40] }, 'scenarios.holdInBand');
  const dtp = obj(s['dipThenPin'] ?? { dipPct: 50, pushMultiple: 2, hours: 3 }, 'scenarios.dipThenPin');
  const nc = obj(s['navConfirm'] ?? { disagreeBps: 300, confirmSecs: 3_300, navMaxAgeSecs: 46_800, pushDownPct: 30, fallPct: 30 }, 'scenarios.navConfirm');
  const so = obj(s['sourceOutage'] ?? { hours: 6, marketDropPct: 5, fallbackSecs: 21_600 }, 'scenarios.sourceOutage');
  const y = obj(r['yieldblox'], 'yieldblox');
  const minHf = num(p, 'minHealthFactor', 'portfolio', 1, 100);
  const maxHf = num(p, 'maxHealthFactor', 'portfolio', minHf, 100, { minExclusive: true });
  const yb: YieldBloxInput = {
    suppliedTokens: num(y, 'suppliedTokens', 'yieldblox', 0, 1e15, { minExclusive: true }),
    refPriceUsd: num(y, 'refPriceUsd', 'yieldblox', 0, 1e9, { minExclusive: true }),
    cFactor: num(y, 'cFactor', 'yieldblox', 0, 1, { minExclusive: true }),
    capBps: num(y, 'capBps', 'yieldblox', 0, 4_294_967_295, { integer: true }),
    typicalHardBandBps: num(y, 'typicalHardBandBps', 'yieldblox', 0, 4_294_967_295, { integer: true }),
    wideHardBandBps: num(y, 'wideHardBandBps', 'yieldblox', 0, 4_294_967_295, { integer: true }),
    maxAgeSecs: num(y, 'maxAgeSecs', 'yieldblox', 0, 86_399, { minExclusive: true, integer: true }),
    sourceMultiple: num(y, 'sourceMultiple', 'yieldblox', 0, 1e6, { minExclusive: true }),
    availableUsdc: num(y, 'availableUsdc', 'yieldblox', 0, 1e15),
    reportedBorrowUsdc: num(y, 'reportedBorrowUsdc', 'yieldblox', 0, 1e15),
  };
  if (yb.capBps > yb.typicalHardBandBps || yb.capBps > yb.wideHardBandBps) throw new SimConfigError('yieldblox.capBps must not exceed the hard bands');
  if (Math.abs(Math.round(yb.refPriceUsd * 100) - yb.refPriceUsd * 100) > 1e-6) throw new SimConfigError('yieldblox.refPriceUsd must have at most 2 decimals');
  for (const band of [yb.typicalHardBandBps, yb.wideHardBandBps]) {
    const c: AssetConfig = { mode: 'Guarded', refPrice: BigInt(Math.round(yb.refPriceUsd * 100)) * 10n ** 12n, capBps: yb.capBps, hardBandBps: band, lowBandBps: 10_000, windowSecs: 0n, maxAgeSecs: BigInt(yb.maxAgeSecs), maxRefStepBps: 0, minRefIntervalSecs: 3_600n };
    if (!validateConfig(c)) throw new SimConfigError(`yieldblox hard band ${band} bps is not a config the adapter accepts`);
  }
  return {
    inputs: { card: str(inputs, 'card', 'inputs'), riskReport: str(inputs, 'riskReport', 'inputs') },
    portfolio: {
      positions: num(p, 'positions', 'portfolio', 2, 10_000, { integer: true }),
      minHealthFactor: minHf,
      maxHealthFactor: maxHf,
      collateralTokensPerPosition: num(p, 'collateralTokensPerPosition', 'portfolio', 0, 1e15, { minExclusive: true }),
    },
    liquidation: { liquidatorMarginRate: num(l, 'liquidatorMarginRate', 'liquidation', 0, 1) },
    backstop: {
      blnd: num(b, 'blnd', 'backstop', 0, 1e15),
      usdc: num(b, 'usdc', 'backstop', 0, 1e15),
      blndPriceUsd: num(b, 'blndPriceUsd', 'backstop', 0, 1e9),
    },
    scenarios: {
      priceDropsPct: numList(s, 'priceDropsPct', 'scenarios', 0, 99),
      staleOracle: {
        hours: num(stale, 'hours', 'scenarios.staleOracle', 1, 23, { integer: true }),
        marketDropPct: num(stale, 'marketDropPct', 'scenarios.staleOracle', 0, 99),
      },
      pumpMultiples: numList(s, 'pumpMultiples', 'scenarios', 1, 1e6),
      liquidityCut: {
        cutPct: num(cut, 'cutPct', 'scenarios.liquidityCut', 0, 100, { minExclusive: true }),
        marketDropsPct: numList(cut, 'marketDropsPct', 'scenarios.liquidityCut', 0, 99),
      },
      breakerAttack: {
        marketDropPct: num(ba, 'marketDropPct', 'scenarios.breakerAttack', 0, 99, { minExclusive: true }),
        pushMultiple: num(ba, 'pushMultiple', 'scenarios.breakerAttack', 1, 1e6, { minExclusive: true }),
        holdHours: num(ba, 'holdHours', 'scenarios.breakerAttack', 0, 72, { minExclusive: true }),
      },
      holdAboveBand: {
        marketDropPct: num(hb, 'marketDropPct', 'scenarios.holdAboveBand', 0, 99, { minExclusive: true }),
        pushMultiple: num(hb, 'pushMultiple', 'scenarios.holdAboveBand', 1, 1e6, { minExclusive: true }),
        hours: num(hb, 'hours', 'scenarios.holdAboveBand', 0, 23, { minExclusive: true }),
      },
      downwardPush: {
        pushDownPct: num(dp, 'pushDownPct', 'scenarios.downwardPush', 0, 99, { minExclusive: true }),
        heldRecords: numList(dp, 'heldRecords', 'scenarios.downwardPush', 0, 12).map((n) => {
          if (!Number.isInteger(n)) throw new SimConfigError('scenarios.downwardPush.heldRecords must be integers');
          return n;
        }),
      },
      navMove: {
        dropPct: num(nm, 'dropPct', 'scenarios.navMove', 0, 99, { minExclusive: true }),
        risePct: num(nm, 'risePct', 'scenarios.navMove', 0, 1000, { minExclusive: true }),
      },
      navDrift: {
        days: num(nd, 'days', 'scenarios.navDrift', 0, 3650, { integer: true }),
        dailyGrowthPct: num(nd, 'dailyGrowthPct', 'scenarios.navDrift', -10, 10),
        dropPct: num(nd, 'dropPct', 'scenarios.navDrift', 0, 99, { minExclusive: true }),
      },
      crash: {
        dropPct: num(cr, 'dropPct', 'scenarios.crash', 0, 99, { minExclusive: true }),
        hours: num(cr, 'hours', 'scenarios.crash', 1, 240, { integer: true }),
      },
      interest: {
        borrowAprPct: num(ia, 'borrowAprPct', 'scenarios.interest', 0, 1000),
        navAprPct: num(ia, 'navAprPct', 'scenarios.interest', -99, 1000),
        days: numList(ia, 'days', 'scenarios.interest', 0, 3650),
      },
      auction: {
        dropsPct: numList(au, 'dropsPct', 'scenarios.auction', 0, 99),
        ledgerSecs: num(au, 'ledgerSecs', 'scenarios.auction', 0, 60, { minExclusive: true }),
      },
      cascade: {
        dropPct: num(ca, 'dropPct', 'scenarios.cascade', 0, 99, { minExclusive: true }),
        maxRounds: num(ca, 'maxRounds', 'scenarios.cascade', 1, 1000, { integer: true }),
        depthFactor: num(ca, 'depthFactor', 'scenarios.cascade', 0, 1, { minExclusive: true }),
      },
      backstopStress: { blndDropsPct: [0, ...numList(bs, 'blndDropsPct', 'scenarios.backstopStress', 0, 100)] },
      holdInBand: { marketDropsPct: numList(ib, 'marketDropsPct', 'scenarios.holdInBand', 0, 99) },
      dipThenPin: {
        dipPct: num(dtp, 'dipPct', 'scenarios.dipThenPin', 0, 99, { minExclusive: true }),
        pushMultiple: num(dtp, 'pushMultiple', 'scenarios.dipThenPin', 1, 1e6, { minExclusive: true }),
        hours: num(dtp, 'hours', 'scenarios.dipThenPin', 0, 23, { minExclusive: true }),
      },
      navConfirm: {
        disagreeBps: num(nc, 'disagreeBps', 'scenarios.navConfirm', 0, 9_999, { integer: true, minExclusive: true }),
        confirmSecs: num(nc, 'confirmSecs', 'scenarios.navConfirm', 0, 86_399, { integer: true, minExclusive: true }),
        navMaxAgeSecs: num(nc, 'navMaxAgeSecs', 'scenarios.navConfirm', 0, 86_399, { integer: true, minExclusive: true }),
        pushDownPct: num(nc, 'pushDownPct', 'scenarios.navConfirm', 0, 99, { minExclusive: true }),
        fallPct: num(nc, 'fallPct', 'scenarios.navConfirm', 0, 99, { minExclusive: true }),
      },
      sourceOutage: {
        hours: num(so, 'hours', 'scenarios.sourceOutage', 1, 23, { integer: true }),
        marketDropPct: num(so, 'marketDropPct', 'scenarios.sourceOutage', 0, 99),
        fallbackSecs: num(so, 'fallbackSecs', 'scenarios.sourceOutage', 1, 86_399, { integer: true }),
      },
    },
    yieldblox: yb,
  };
}

/** What the simulator takes from the risk engine's report. */
export interface ReportInputs {
  symbol: string;
  pool: PoolParams;
  verdict: string;
  /** Risk engine's own bound, for cross-checking: supply_cap × cap price × c_factor. */
  maxBorrowUsd: number;
}

function intField(o: Obj, key: string, path: string): bigint {
  const v = o[key];
  if (typeof v === 'number' && Number.isInteger(v)) return BigInt(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
  throw new SimConfigError(`${path}.${key} must be an integer`);
}

/** An integer field that reports from before D10/D11 do not have. */
function optIntField(o: Obj, key: string, path: string, fallback: bigint): bigint {
  return o[key] === undefined ? fallback : intField(o, key, path);
}

export function parseReportInputs(raw: unknown): ReportInputs {
  const r = obj(raw, 'report');
  const verdict = obj(r['verdict'], 'report.verdict');
  const rec = r['recommendations'];
  const analysis = r['analysis'];
  if (rec === null || rec === undefined || analysis === null || analysis === undefined) {
    throw new SimConfigError(`report has no recommendations (verdict ${String(verdict['status'])}): nothing to stress-test`);
  }
  const recs = obj(rec, 'report.recommendations');
  const a = obj(analysis, 'report.analysis');
  const rwa = obj(obj(recs['rwaReserve'], 'rwaReserve')['config'], 'rwaReserve.config');
  const ad = obj(obj(obj(recs['adapter'], 'adapter')['rwa'], 'adapter.rwa')['config'], 'adapter.rwa.config');
  const maxUtil = obj(obj(recs['debtReserve'], 'debtReserve')['max_util'], 'debtReserve.max_util');
  const assumptions = obj(r['assumptions'], 'report.assumptions');
  const prices = obj(a['prices'], 'analysis.prices');
  const bounds = obj(a['bounds'], 'analysis.bounds');
  const resolution = prices['sourceResolutionSecs'] === undefined || prices['sourceResolutionSecs'] === null ? 300 : Number(intField(prices, 'sourceResolutionSecs', 'analysis.prices'));
  if (!(resolution > 0)) throw new SimConfigError('analysis.prices.sourceResolutionSecs must be > 0');
  const token = obj(r['token'], 'report.token');

  const decimals = Number(intField(rwa, 'decimals', 'rwaReserve.config'));
  if (!(decimals >= 0 && decimals <= 18)) throw new SimConfigError('rwaReserve.config.decimals must be in [0, 18] (Blend)');
  const oracleDecimals = Number(intField(prices, 'oracleDecimals', 'analysis.prices'));
  if (!(oracleDecimals >= 2 && oracleDecimals <= 18)) throw new SimConfigError('analysis.prices.oracleDecimals must be in [2, 18]');
  if (ad['mode'] !== 'Guarded') throw new SimConfigError('adapter.rwa.config.mode must be Guarded');
  const adapter: AssetConfig = {
    mode: 'Guarded',
    refPrice: intField(ad, 'ref_price', 'adapter.rwa.config'),
    capBps: Number(intField(ad, 'cap_bps', 'adapter.rwa.config')),
    hardBandBps: Number(intField(ad, 'hard_band_bps', 'adapter.rwa.config')),
    // Reports from before D11 have no window: the D1 behaviour.
    lowBandBps: Number(optIntField(ad, 'low_band_bps', 'adapter.rwa.config', 10_000n)),
    windowSecs: optIntField(ad, 'window_secs', 'adapter.rwa.config', 0n),
    maxAgeSecs: intField(ad, 'max_age_secs', 'adapter.rwa.config'),
    maxRefStepBps: Number(optIntField(ad, 'max_ref_step_bps', 'adapter.rwa.config', 0n)),
    minRefIntervalSecs: optIntField(ad, 'min_ref_interval_secs', 'adapter.rwa.config', MIN_REF_INTERVAL_SECS),
  };
  if (!validateConfig(adapter)) throw new SimConfigError('adapter.rwa.config is not a config the adapter accepts');
  const cFactor = Number(intField(rwa, 'c_factor', 'rwaReserve.config')) / 1e7;
  if (!(cFactor > 0 && cFactor <= 1)) throw new SimConfigError('rwaReserve.config.c_factor must be in (0, 1e7]');
  const poolSizeUsd = Number(assumptions['targetPoolSizeUsd']);
  if (!(poolSizeUsd > 0 && Number.isFinite(poolSizeUsd))) throw new SimConfigError('report.assumptions.targetPoolSizeUsd must be a positive number');
  const maxUtilOnChain = Number(intField(maxUtil, 'onChain', 'debtReserve.max_util'));
  if (!(maxUtilOnChain > 0 && maxUtilOnChain <= 1e7)) throw new SimConfigError('debtReserve.max_util.onChain must be in (0, 1e7] (Blend)');
  const supplyCap = intField(rwa, 'supply_cap', 'rwaReserve.config');
  if (supplyCap <= 0n) throw new SimConfigError('rwaReserve.config.supply_cap must be > 0');
  const maxBorrowUsd = Number(bounds['maxBorrowUsd']);
  if (!Number.isFinite(maxBorrowUsd)) throw new SimConfigError('analysis.bounds.maxBorrowUsd must be a number');
  return {
    symbol: typeof token['symbol'] === 'string' ? token['symbol'] : 'RWA',
    verdict: String(verdict['status']),
    maxBorrowUsd,
    pool: {
      cFactor,
      supplyCapTokens: Number(supplyCap) / 10 ** decimals,
      poolSizeUsd,
      maxUtil: maxUtilOnChain / 1e7,
      refPriceUsd: Number(adapter.refPrice) / 10 ** oracleDecimals,
      oracleDecimals,
      adapter,
      sourceResolutionSecs: resolution,
    },
  };
}

export interface LoadedInputs {
  config: SimConfig;
  configPath: string;
  /** The risk-engine config the market ladder (numerics) and the backtest floors were built with. */
  riskConfig: RiskConfig;
  /** SHA-256 of the simulator config file's bytes. */
  configSha256: string;
  cardPath: string;
  reportPath: string;
  report: ReportInputs;
  context: SimContext;
}

/** SHA-256 (hex) of a risk config's canonical JSON: key order as parsed, which `parseRiskConfig` fixes. */
export function riskConfigSha256(riskConfig: RiskConfig): string {
  return createHash('sha256').update(JSON.stringify(riskConfig)).digest('hex');
}

function readJson(path: string, what: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new SimConfigError(`Cannot read ${what} ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The market ladder and push costs from the card, the pool from the report. */
export function buildContext(config: SimConfig, card: unknown, reportRaw: unknown, riskConfig: RiskConfig = loadRiskConfig()): { report: ReportInputs; context: SimContext } {
  const report = parseReportInputs(reportRaw);
  const venues = buildVenues(parseRiskCard(card));
  const ladder: UsdLevel[] = liquidationLadder(venues, riskConfig.numerics);
  const pool = report.pool;
  const portfolio = syntheticPortfolio({ ...config.portfolio, refPriceUsd: pool.refPriceUsd, cFactor: pool.cFactor });
  const collateral = portfolio.reduce((s, p) => s + p.collateralTokens, 0);
  if (collateral > pool.supplyCapTokens) throw new SimConfigError(`portfolio collateral ${collateral} exceeds the supply cap ${pool.supplyCapTokens}`);
  const debt = portfolio.reduce((s, p) => s + p.debtUsd, 0);
  if (debt > pool.poolSizeUsd * pool.maxUtil) throw new SimConfigError(`portfolio debt ${debt.toFixed(2)} exceeds pool size × max_util`);
  const b = config.backstop;
  return {
    report,
    context: {
      pool,
      portfolio,
      ladder,
      liquidatorMargin: config.liquidation.liquidatorMarginRate,
      backstopUsd: b.blnd * b.blndPriceUsd + b.usdc,
      pushCostUsd: (multiple) => {
        const c = costToPushUp(venues, pool.refPriceUsd * multiple, pool.refPriceUsd).cheapest;
        return c === null ? null : Math.max(0, c.netUsd);
      },
      pushDownCostUsd: (multiple) => {
        const c = costToPushDown(venues, pool.refPriceUsd * multiple, pool.refPriceUsd).cheapest;
        return c === null ? null : Math.max(0, c.netUsd);
      },
    },
  };
}

/** Load the config file and the card and report it points to (paths relative to the config file). */
export function loadInputs(configPath: string = DEFAULT_SIM_CONFIG_PATH, riskConfig: RiskConfig = loadRiskConfig()): LoadedInputs {
  let configBytes: Buffer;
  try {
    configBytes = readFileSync(configPath);
  } catch (e) {
    throw new SimConfigError(`Cannot read simulator config ${configPath}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const config = parseSimConfig(readJson(configPath, 'simulator config'));
  const base = dirname(resolve(configPath));
  const cardPath = resolve(base, config.inputs.card);
  const reportPath = resolve(base, config.inputs.riskReport);
  const { report, context } = buildContext(config, readJson(cardPath, 'risk card'), readJson(reportPath, 'risk report'), riskConfig);
  return { config, configPath, riskConfig, configSha256: createHash('sha256').update(configBytes).digest('hex'), cardPath, reportPath, report, context };
}
