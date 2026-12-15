/**
 * The simulation report: every scenario as chart-ready JSON plus the inputs
 * it was run with. Schema is versioned for apps/web (Phase 6).
 */
import { relative } from 'node:path';
import { capPrice } from './adapter.ts';
import { riskConfigSha256, type LoadedInputs } from './config.ts';
import { fromOracleUnits, totalDebt } from './model.ts';
import { SCENARIO_IDS } from './scenario-list.ts';
import { auctionDynamics, backstopStress, breakerAttack, cascade, downwardPush, holdAboveBand, interestAccrual, navDriftThenDrop, navMove, crashDay } from './attacks.ts';
import { dipThenPin, holdInBand, refCutRwa, refCutUsdc } from './d16.ts';
import { navFeedFail, pushDownNav } from './d17.ts';
import { sourceOutage } from './d19.ts';
import { issuerFreeze, liquidityCut, priceDrops, pump, staleOracle, yieldBlox, type ScenarioResult } from './scenarios.ts';

export const SIM_REPORT_SCHEMA = 'aegisfi.simulation-report';
/** 1.1.0 (audit fixes): seven more scenarios, `pool.lowBandPriceUsd`, `pool.windowSecs`. Additive. 1.6.0 (D16): four more scenarios (hold-in-band, dip-then-pin, ref-cut-rwa, ref-cut-usdc). 1.7.0 (D17): push-down-nav, nav-feed-fail. */
export const SIM_REPORT_VERSION = '1.8.0';

export interface SimulationReport {
  schema: typeof SIM_REPORT_SCHEMA;
  schemaVersion: typeof SIM_REPORT_VERSION;
  generatedAt: string;
  inputs: {
    config: string;
    card: string;
    riskReport: string;
    /** What the numbers depend on, so a report made with another config can be told apart (added without a version bump: additive). */
    snapshot: { simConfigSha256: string; riskConfigSha256: string; riskNumerics: { ammPriceStep: number; ammMaxMove: number } };
  };
  pool: {
    symbol: string;
    riskVerdict: string;
    cFactor: number;
    supplyCapTokens: number;
    poolSizeUsd: number;
    maxUtil: number;
    refPriceUsd: number;
    capPriceUsd: number;
    hardBandPriceUsd: number;
    lowBandPriceUsd: number;
    windowSecs: number;
    maxAgeSecs: number;
    /** supply_cap × cap price × c_factor (the brief's bound). */
    maxBorrowUsd: number;
  };
  portfolio: {
    positions: number;
    minHealthFactor: number;
    maxHealthFactor: number;
    collateralTokens: number;
    debtUsd: number;
    healthFactors: number[];
  };
  backstop: { usd: number; blnd: number; usdc: number; blndPriceUsd: number; note: string };
  liquidatorMarginRate: number;
  scenarios: ScenarioResult[];
}

const r2 = (x: number) => Math.round(x * 100) / 100;
const r4 = (x: number) => Math.round(x * 10_000) / 10_000;

export function runAll(inputs: LoadedInputs, now: Date = new Date()): SimulationReport {
  const { config, context: ctx, report } = inputs;
  const pool = ctx.pool;
  const s = config.scenarios;
  const cap = fromOracleUnits(capPrice(pool.adapter)!, pool.oracleDecimals);
  const band = pool.refPriceUsd * (1 + pool.adapter.hardBandBps / 10_000);
  const maxBorrow = pool.supplyCapTokens * cap * pool.cFactor;
  const scenarios = [
    priceDrops(ctx, s.priceDropsPct),
    staleOracle(ctx, s.staleOracle.hours, s.staleOracle.marketDropPct),
    pump(ctx, s.pumpMultiples),
    liquidityCut(ctx, s.liquidityCut.cutPct, s.liquidityCut.marketDropsPct),
    issuerFreeze(ctx),
    yieldBlox(ctx, config.yieldblox),
    breakerAttack(ctx, s.breakerAttack.marketDropPct, s.breakerAttack.pushMultiple, s.breakerAttack.holdHours),
    holdAboveBand(ctx, s.holdAboveBand.marketDropPct, s.holdAboveBand.pushMultiple, s.holdAboveBand.hours),
    downwardPush(ctx, s.downwardPush.pushDownPct, s.downwardPush.heldRecords),
    navMove(ctx, s.navMove.dropPct, s.navMove.risePct),
    navDriftThenDrop(ctx, s.navDrift.days, s.navDrift.dailyGrowthPct, s.navDrift.dropPct),
    crashDay(ctx, s.crash.dropPct, s.crash.hours),
    interestAccrual(ctx, s.interest.borrowAprPct, s.interest.navAprPct, s.interest.days),
    auctionDynamics(ctx, s.auction.dropsPct, s.auction.ledgerSecs),
    cascade(ctx, s.cascade.dropPct, s.cascade.maxRounds, s.cascade.depthFactor),
    backstopStress(ctx, config.backstop, s.backstopStress.blndDropsPct, maxBorrow),
    holdInBand(ctx, s.holdInBand.marketDropsPct),
    dipThenPin(ctx, s.dipThenPin.dipPct, s.dipThenPin.pushMultiple, s.dipThenPin.hours),
    refCutRwa(ctx),
    refCutUsdc(ctx),
    pushDownNav(ctx, s.navConfirm),
    navFeedFail(ctx, s.navConfirm),
    sourceOutage(ctx, s.navConfirm, s.sourceOutage),
  ];
  // The web page shows SCENARIO_IDS.length: keep the list and the run in step.
  if (scenarios.map((x) => x.id).join() !== SCENARIO_IDS.join()) throw new Error('SCENARIO_IDS does not match the scenarios runAll produces');
  const rel = (p: string) => relative(process.cwd(), p).replaceAll('\\', '/');
  return {
    schema: SIM_REPORT_SCHEMA,
    schemaVersion: SIM_REPORT_VERSION,
    generatedAt: now.toISOString(),
    inputs: {
      config: rel(inputs.configPath),
      card: rel(inputs.cardPath),
      riskReport: rel(inputs.reportPath),
      snapshot: {
        simConfigSha256: inputs.configSha256,
        riskConfigSha256: riskConfigSha256(inputs.riskConfig),
        riskNumerics: { ammPriceStep: inputs.riskConfig.numerics.ammPriceStep, ammMaxMove: inputs.riskConfig.numerics.ammMaxMove },
      },
    },
    pool: {
      symbol: report.symbol,
      riskVerdict: report.verdict,
      cFactor: pool.cFactor,
      supplyCapTokens: pool.supplyCapTokens,
      poolSizeUsd: pool.poolSizeUsd,
      maxUtil: pool.maxUtil,
      refPriceUsd: pool.refPriceUsd,
      capPriceUsd: cap,
      hardBandPriceUsd: band,
      lowBandPriceUsd: pool.refPriceUsd * (1 - pool.adapter.lowBandBps / 10_000),
      windowSecs: Number(pool.adapter.windowSecs),
      maxAgeSecs: Number(pool.adapter.maxAgeSecs),
      maxBorrowUsd: r2(maxBorrow),
    },
    portfolio: {
      positions: ctx.portfolio.length,
      minHealthFactor: config.portfolio.minHealthFactor,
      maxHealthFactor: config.portfolio.maxHealthFactor,
      collateralTokens: ctx.portfolio.reduce((a, p) => a + p.collateralTokens, 0),
      debtUsd: r2(totalDebt(ctx.portfolio)),
      healthFactors: ctx.portfolio.map((p) => r4(p.initialHealthFactor)),
    },
    backstop: {
      usd: r2(ctx.backstopUsd),
      ...config.backstop,
      note: 'BLND:USDC LP deposited in the Phase 4 testnet backstop (just above the activation threshold); BLND valued at blndPriceUsd.',
    },
    liquidatorMarginRate: ctx.liquidatorMargin,
    scenarios,
  };
}

/** A short human summary (stderr). */
export function summary(r: SimulationReport): string {
  const lines = [
    `Pool      ${r.pool.symbol}: c_factor ${r.pool.cFactor}, supply cap ${r.pool.supplyCapTokens}, ref ${r.pool.refPriceUsd.toFixed(6)}, cap ${r.pool.capPriceUsd.toFixed(6)}, B_max ${r.pool.maxBorrowUsd.toLocaleString('en-US')} USD`,
    `Portfolio ${r.portfolio.positions} positions, HF ${r.portfolio.minHealthFactor}–${r.portfolio.maxHealthFactor}, debt ${r.portfolio.debtUsd.toLocaleString('en-US')} USD; backstop ${r.backstop.usd.toLocaleString('en-US')} USD`,
  ];
  for (const sc of r.scenarios) {
    lines.push(sc.title);
    for (const v of sc.variants) {
      const extra = v.extra?.['attackerBorrowUsd'] ?? v.extra?.['borrowUsd'];
      lines.push(
        `  ${v.label.padEnd(58)} liquidated ${String(v.liquidatedPositions).padStart(2)}  bad debt ${v.badDebtUsd.toLocaleString('en-US').padStart(12)}  coverage ${(v.backstopCoverage * 100).toFixed(1).padStart(5)}%${extra !== undefined ? `  borrow ${Number(extra).toLocaleString('en-US')}` : ''}`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
}
