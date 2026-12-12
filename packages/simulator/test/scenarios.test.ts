import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadInputs } from '../src/config.ts';
import { totalDebt } from '../src/model.ts';
import { runAll, SIM_REPORT_SCHEMA } from '../src/report.ts';
import { pump, staleOracle, yieldBlox, type ScenarioResult, type SimContext, type VariantResult } from '../src/scenarios.ts';
import { BLND_WEIGHT, haltTimeline } from '../src/attacks.ts';
import { healthFactor } from '../src/model.ts';
import { SCENARIO_IDS } from '../src/scenario-list.ts';

const inputs = loadInputs();
const report = runAll(inputs, new Date('2026-12-04T00:00:00Z'));
const ctx = inputs.context;
const sc = (id: string): ScenarioResult => report.scenarios.find((s) => s.id === id)!;
const v = (s: string, id: string): VariantResult => sc(s).variants.find((x) => x.id === id)!;

describe('report', () => {
  it('covers the five scenarios, the YieldBlox replay and the audit scenarios', () => {
    expect(report.schema).toBe(SIM_REPORT_SCHEMA);
    expect(report.scenarios.map((s) => s.id)).toEqual([...SCENARIO_IDS]);
    expect(SCENARIO_IDS).toHaveLength(23);
    expect(report.scenarios.map((s) => s.id)).toEqual([
      'price-drop',
      'stale-oracle',
      'pump',
      'liquidity-cut',
      'issuer-freeze',
      'yieldblox',
      'breaker-attack',
      'hold-above-band',
      'downward-push',
      'nav-move',
      'nav-drift',
      'crash',
      'interest-accrual',
      'auction',
      'cascade',
      'backstop-stress',
      'hold-in-band',
      'dip-then-pin',
      'ref-cut-rwa',
      'ref-cut-usdc',
      'push-down-nav',
      'nav-feed-fail',
      'source-outage',
    ]);
    expect(report.pool).toMatchObject({ windowSecs: 3600 });
    expect(report.pool.lowBandPriceUsd).toBeCloseTo(1.08 * 0.9, 12);
    expect(report.portfolio.positions).toBe(50);
    expect(Math.min(...report.portfolio.healthFactors)).toBe(1.05);
    expect(Math.max(...report.portfolio.healthFactors)).toBe(2);
  });

  it('runs the main suite idempotently: a second run on the same context gives the same scenarios', () => {
    // Regression: ref-cut-rwa sold into the shared ladder and so changed nav-feed-fail (and the next run).
    const again = runAll(inputs, new Date('2026-12-04T00:00:00Z'));
    expect(JSON.stringify(again)).toBe(JSON.stringify(report));
    expect(JSON.stringify(runAll(loadInputs(), new Date('2026-12-04T00:00:00Z')))).toBe(JSON.stringify(report));
  });

  it('gives every scenario chart columns aligned with its variants', () => {
    for (const s of report.scenarios) {
      expect(s.variants.length).toBeGreaterThan(0);
      expect(s.chart.x).toEqual(s.variants.map((x) => x.label));
      expect(s.chart.liquidatedPositions).toEqual(s.variants.map((x) => x.liquidatedPositions));
      expect(s.chart.badDebtUsd).toEqual(s.variants.map((x) => x.badDebtUsd));
      expect(s.chart.backstopCoverage).toEqual(s.variants.map((x) => x.backstopCoverage));
      for (const x of s.variants) {
        expect(x.backstopCoverage).toBeGreaterThanOrEqual(0);
        expect(x.backstopCoverage).toBeLessThanOrEqual(1);
        expect(x.badDebtUsd).toBeGreaterThanOrEqual(0);
        expect(x.liquidatedPositions).toBeLessThanOrEqual(x.liquidatablePositions);
        if (x.badDebtUsd === 0) expect(x.backstopCoverage).toBe(1);
      }
    }
    // Round-trips through JSON (no bigint, no NaN/Infinity).
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  });

  it('agrees with the risk engine on B_max', () => {
    expect(report.pool.maxBorrowUsd).toBeCloseTo(inputs.report.maxBorrowUsd, 1);
    expect(report.backstop.usd).toBe(62_501.25);
  });
});

describe('NAV drift, then a drop, with ref steps (D13)', () => {
  const steps = v('nav-drift', 'nav-drift-ref-steps');
  it('never loses the price and follows the market at every hour', () => {
    expect(steps.extra).toMatchObject({ hoursWithoutPrice: 0, pricesMatchMarket: 'yes', maxDriftGapPct: 0 });
    expect(steps.oraclePriceUsd).toBeCloseTo(steps.marketPriceUsd, 9);
    // 30 days at +0.01%/day, then −3%: ref catches up in ceil(ln(1/0.97·…)/ln(1.005)) hourly steps.
    const nav30 = 1.0001 ** 30;
    const hours = Math.ceil(Math.log(nav30 / (nav30 * 0.97)) / -Math.log(1 - 0.005));
    expect(steps.extra!['refCatchUpHours']).toBe(hours);
  });
  it('liquidates exactly what the market puts under, like no adapter', () => {
    const raw = v('nav-drift', 'nav-drift-raw');
    for (const x of sc('nav-drift').variants) {
      expect(x.liquidatablePositions).toBe(raw.liquidatablePositions);
      expect(x.blockedPositions).toBe(0);
      expect(x.badDebtUsd).toBe(0);
    }
    // The ref steps reach the NAV in the series; the drift phase tracks it daily.
    const drift = sc('nav-drift').series!.filter((r) => r['phase'] === 'drift');
    expect(drift).toHaveLength(31);
    for (const r of drift) expect(r['refUsd']).toBe(r['navUsd']);
  });
});

describe('price drops', () => {
  it('match with and without the adapter (downward moves pass) and get worse with depth', () => {
    for (const d of [5, 15, 30]) {
      const a = v('price-drop', `drop${d}-aegis`);
      const r = v('price-drop', `drop${d}-raw`);
      expect(a.oraclePriceUsd).toBe(r.oraclePriceUsd);
      expect(a.oraclePriceUsd).toBeCloseTo(ctx.pool.refPriceUsd * (1 - d / 100), 9);
      expect({ ...a, id: '', label: '', oracle: 'raw' }).toEqual({ ...r, id: '', label: '', oracle: 'raw' });
    }
    const liq = [5, 15, 30].map((d) => v('price-drop', `drop${d}-aegis`).liquidatedPositions);
    expect(liq[0]).toBeLessThanOrEqual(liq[1]!);
    expect(liq[1]).toBeLessThanOrEqual(liq[2]!);
    expect(liq[2]).toBeGreaterThan(0);
  });

  it('liquidates exactly the positions whose health factor falls below 1', () => {
    for (const d of [5, 15, 30]) {
      const expected = ctx.portfolio.filter((p) => p.initialHealthFactor * (1 - d / 100) < 1).length;
      expect(v('price-drop', `drop${d}-aegis`).liquidatablePositions).toBe(expected);
    }
  });
});

describe('stale oracle', () => {
  const s = sc('stale-oracle');
  it('the adapter returns None between max_age and the resumed feed; the raw source keeps the stale price', () => {
    const hours = s.series!.length - 1;
    for (const row of s.series!.slice(1, hours)) {
      expect(row['aegisStaleOraclePriceUsd']).toBeNull();
      expect(row['rawStaleOraclePriceUsd']).toBeCloseTo(ctx.pool.refPriceUsd, 12);
      expect(row['liquidatedAegisStale']).toBe(0);
      expect(row['liquidatedRawStale']).toBe(0);
    }
    expect(s.series![hours]!['aegisStaleOraclePriceUsd']).toBe(s.series![hours]!['freshOraclePriceUsd']);
    expect(v('stale-oracle', 'aegis-stale').blockedPositions).toBeGreaterThan(0);
    expect(v('stale-oracle', 'raw-stale').blockedPositions).toBe(0);
  });

  it('every overdue liquidation happens once the feed resumes', () => {
    expect(v('stale-oracle', 'aegis-stale').liquidatedPositions).toBe(v('stale-oracle', 'fresh').liquidatedPositions);
  });
});

describe('pump', () => {
  const room = ctx.pool.supplyCapTokens - ctx.portfolio.reduce((a, p) => a + p.collateralTokens, 0);
  const available = ctx.pool.poolSizeUsd * ctx.pool.maxUtil - totalDebt(ctx.portfolio);

  it('above the hard band the adapter answers the cap (D15): the borrow is bounded as at the band edge', () => {
    const edge = v('pump', 'pump-band-edge-aegis');
    for (const m of [10, 100]) {
      const a = v('pump', `pump${m}-aegis`);
      expect(a.oraclePriceUsd).toBe(report.pool.capPriceUsd);
      expect(a.extra!['attackerBorrowUsd']).toBe(edge.extra!['attackerBorrowUsd']);
      expect(Number(a.extra!['attackerBorrowUsd'])).toBeLessThanOrEqual(report.pool.maxBorrowUsd);
      expect(a.badDebtUsd).toBe(0);
      expect(Number(a.extra!['attackerProfitUsd'])).toBeLessThanOrEqual(0); // only the push cost
    }
  });

  it('without the adapter the attacker borrows room × pumped price × c_factor, up to max_util', () => {
    for (const m of [10, 100]) {
      const r = v('pump', `pump${m}-raw`);
      expect(r.extra!['attackerBorrowUsd']).toBeCloseTo(Math.min(room * ctx.pool.refPriceUsd * m * ctx.pool.cFactor, available), 1);
      expect(r.badDebtUsd).toBeGreaterThan(0);
      expect(r.backstopCoverage).toBeLessThan(1);
    }
  });

  it('just inside the band the borrow is bounded by room × cap price × c_factor and loses money', () => {
    const e = v('pump', 'pump-band-edge-aegis');
    expect(e.oraclePriceUsd).toBe(report.pool.capPriceUsd);
    expect(e.extra!['attackerBorrowUsd']).toBeCloseTo(room * report.pool.capPriceUsd * ctx.pool.cFactor, 1);
    expect(Number(e.extra!['attackerBorrowUsd'])).toBeLessThanOrEqual(report.pool.maxBorrowUsd);
    expect(e.badDebtUsd).toBe(0);
    expect(Number(e.extra!['attackerProfitUsd'])).toBeLessThanOrEqual(0);
  });
});

describe('liquidity cut', () => {
  it('never lowers bad debt, and raises it once liquidations leave the bid wall', () => {
    for (const d of [15, 30]) {
      expect(v('liquidity-cut', `drop${d}-cut-aegis`).badDebtUsd).toBeGreaterThanOrEqual(v('liquidity-cut', `drop${d}-full-aegis`).badDebtUsd);
    }
    expect(v('liquidity-cut', 'drop30-cut-aegis').badDebtUsd).toBeGreaterThan(v('liquidity-cut', 'drop30-full-aegis').badDebtUsd);
    expect(v('liquidity-cut', 'drop30-full-aegis')).toMatchObject({ badDebtUsd: v('price-drop', 'drop30-aegis').badDebtUsd });
  });
});

describe('issuer freeze', () => {
  it('a temporary freeze strands positions without loss; a permanent one turns all debt bad', () => {
    const debt = Math.round(totalDebt(ctx.portfolio) * 100) / 100;
    for (const k of ['aegis', 'raw']) {
      expect(v('issuer-freeze', `temporary-${k}`).badDebtUsd).toBe(0);
      const p = v('issuer-freeze', `permanent-${k}`);
      expect(p.badDebtUsd).toBe(debt);
      expect(p.backstopCoverage).toBeCloseTo(Math.min(1, ctx.backstopUsd / debt), 4);
    }
  });
});

describe('YieldBlox replay', () => {
  it('reproduces 1,000,196.70 USDC without the adapter and ~11,141 with it', () => {
    const raw = v('yieldblox', 'yieldblox-raw');
    expect(raw.extra!['borrowUsd']).toBe(1_000_196.7);
    // The abandoned USTRY is sold into the order book (moved to 1.05), not valued at 1.05.
    const proceeds = Number(raw.extra!['liquidationProceedsUsd']);
    expect(proceeds).toBeGreaterThan(13_003 * 1.05 * 0.95);
    expect(proceeds).toBeLessThan(13_003 * 1.06);
    expect(raw.badDebtUsd).toBeCloseTo(1_000_196.7 - proceeds / 1.01, 1);
    // D15: no band returns None any more; the typical band is bounded by the cap too.
    expect(v('yieldblox', 'yieldblox-aegis-typical-band').extra!['borrowUsd']).toBe(11_140.97);
    const wide = v('yieldblox', 'yieldblox-aegis-wide-band');
    expect(wide.oraclePriceUsd).toBe(1.071);
    expect(wide.extra!['capPriceUsd']).toBe(1.071);
    expect(wide.extra!['borrowUsd']).toBe(11_140.97); // 13,003 × 1.071 × 0.80
    expect(wide.badDebtUsd).toBe(0);
    expect(wide.extra!['attackerProfitUsd']).toBe(0);
    expect(raw.extra!['attackerProfitUsd']).toBeCloseTo(1_000_196.7 - 13_003 * 1.05, 1);
  });

  it('gives the same numbers as the adapter contract tests', () => {
    // contracts/aegis-adapter/src/test.rs: yieldblox_100x_* (7-decimal USDC).
    const rs = readFileSync(new URL('../../../contracts/aegis-adapter/src/test.rs', import.meta.url), 'utf8');
    expect(rs).toContain('assert_eq!(borrow, 1_092_252 * 10_000_000)');
    expect(rs).toContain('111_409_704_000');
    expect(v('yieldblox', 'yieldblox-raw').extra!['theoreticalBorrowUsd']).toBe(1_092_252);
    expect(Math.round(13_003 * Number(v('yieldblox', 'yieldblox-aegis-wide-band').oraclePriceUsd) * 0.8 * 1e7)).toBe(111_409_704_000);
  });
});

describe('edge configurations', () => {
  const withAdapter = (patch: Partial<SimContext['pool']['adapter']>): SimContext => ({ ...ctx, pool: { ...ctx.pool, adapter: { ...ctx.pool.adapter, ...patch } } });

  it('the band-edge pump lands exactly on the last accepted price for any band and ref', () => {
    for (const [refPrice, hardBandBps] of [[107_980_193_809_335n, 2001], [123_456_789_012_347n, 1337], [99_999_999_999_999n, 2999]] as const) {
      const c = withAdapter({ refPrice, hardBandBps });
      const edge = pump(c, [10]).variants.find((x) => x.id === 'pump-band-edge-aegis')!;
      expect(edge.oraclePriceUsd, `${refPrice} / ${hardBandBps}`).not.toBeNull();
      expect(Number(edge.extra!['attackerBorrowUsd'])).toBeGreaterThan(0);
    }
  });

  it('a stale window shorter than max_age_secs reports no time without a price', () => {
    const c = withAdapter({ maxAgeSecs: 7_200n });
    const s = staleOracle(c, 1, 15);
    expect(s.variants.find((x) => x.id === 'aegis-stale')!.extra!['secondsWithoutPrice']).toBe(0);
  });

  it('refuses a YieldBlox config the adapter would reject', () => {
    expect(() => yieldBlox(ctx, { ...inputs.config.yieldblox, capBps: 6000 })).toThrow(RangeError);
  });
});

describe('breaker attack (D11)', () => {
  const s = sc('breaker-attack');
  const base = v('breaker-attack', 'breaker-honest');
  const underwater = ctx.portfolio.filter((p) => healthFactor(p, ctx.pool.refPriceUsd * 0.92, ctx.pool.cFactor) < 1).length;

  it('the window keeps liquidations going at the honest price', () => {
    expect(underwater).toBeGreaterThan(0);
    expect(base.liquidatedPositions).toBe(underwater);
    const w = v('breaker-attack', 'breaker-attack-aegis-window');
    expect(w.oraclePriceUsd).toBeCloseTo(ctx.pool.refPriceUsd * 0.92, 12);
    expect(w.liquidatedPositions).toBe(underwater);
    expect(w.extra!['escapedLiquidation']).toBe(0);
  });

  it('without the window the stored last good price keeps them going (D15); without the adapter the positions look healthy', () => {
    const d1 = v('breaker-attack', 'breaker-attack-aegis-d1');
    expect(d1.oraclePriceUsd).toBeCloseTo(ctx.pool.refPriceUsd * 0.92, 12);
    expect(d1.blockedPositions).toBe(0);
    expect(d1.liquidatedPositions).toBe(underwater);
    const raw = v('breaker-attack', 'breaker-attack-raw');
    expect(raw.oraclePriceUsd).toBeCloseTo(ctx.pool.refPriceUsd * 2, 12);
    expect(raw.extra!['escapedLiquidation']).toBe(underwater);
    expect(Number(d1.extra!['holdCostPerHourUsd'])).toBeCloseTo(Number(d1.extra!['pushCostPerRecordUsd']) * 12, 1);
    expect(s.assumptions.join(' ')).toMatch(/3600 s/);
  });

  it('times how long liquidations stop while the push is held', () => {
    const res = ctx.pool.sourceResolutionSecs;
    const hold = inputs.config.scenarios.breakerAttack.holdHours * 3600;
    const w = v('breaker-attack', 'breaker-attack-aegis-window');
    const d1 = v('breaker-attack', 'breaker-attack-aegis-d1');
    const raw = v('breaker-attack', 'breaker-attack-raw');
    for (const x of [w, d1, raw]) expect(x.extra!['holdSecs']).toBe(hold);
    // D15: with the honest price stored, the adapter never stops them, window or not.
    expect(w.extra).toMatchObject({ liquidationsStoppedSecs: 0, liquidationsStoppedAfterSecs: null });
    expect(d1.extra).toMatchObject({ liquidationsStoppedSecs: 0, liquidationsStoppedAfterSecs: null });
    // No adapter: stopped from the first record for the whole hold.
    expect(raw.extra).toMatchObject({ liquidationsStoppedSecs: hold, liquidationsStoppedAfterSecs: 0 });
    // An adapter nobody read: the window covers 11 records, then the cap hides them.
    const unread = haltTimeline(ctx, 'aegis-window', 0.92, 2, hold / res, false);
    expect(unread.firstStoppedRecord).toBe(12);
    expect(res).toBeGreaterThan(0);
    expect(base.extra!['holdSecs']).toBeUndefined();
  });

  it('counts no stop without a push, but an in-band pump stops them at once', () => {
    expect(haltTimeline(ctx, 'aegis-window', 0.92, 0.92, 72)).toEqual({ stoppedRecords: 0, firstStoppedRecord: null });
    // Back to ref: inside the band, so it passes; the few underwater borrowers look healthy.
    expect(haltTimeline(ctx, 'aegis-window', 0.92, 1, 72)).toEqual({ stoppedRecords: 72, firstStoppedRecord: 1 });
  });
});

describe('hold above the band (D15)', () => {
  const underwater = ctx.portfolio.filter((p) => healthFactor(p, ctx.pool.refPriceUsd * 0.92, ctx.pool.cFactor) < 1).length;

  it('a pump held above the band for 3 h never halts liquidations: a position stays liquidatable throughout', () => {
    const a = v('hold-above-band', 'hold-aegis-read');
    expect(underwater).toBeGreaterThan(0);
    expect(a.extra).toMatchObject({ holdSecs: 3 * 3600, recordsWithoutPrice: 0, liquidationsStoppedSecs: 0, liquidationsStoppedAfterSecs: null, minLiquidatableDuringHold: underwater });
    expect(a.oraclePriceUsd).toBeCloseTo(ctx.pool.refPriceUsd * 0.92, 12);
    expect(a.liquidatedPositions).toBe(underwater);
  });

  it('never returns None even if nobody read the adapter; without it the positions escape', () => {
    const u = v('hold-above-band', 'hold-aegis-unread');
    expect(u.extra!['recordsWithoutPrice']).toBe(0);
    expect(Number(u.extra!['maxOracleUsd'])).toBeLessThanOrEqual(report.pool.capPriceUsd);
    expect(u.extra!['liquidationsStoppedAfterSecs']).toBe(11 * ctx.pool.sourceResolutionSecs);
    const raw = v('hold-above-band', 'hold-raw');
    expect(raw.extra).toMatchObject({ minLiquidatableDuringHold: 0, liquidationsStoppedSecs: 3 * 3600 });
    expect(sc('hold-above-band').series!.length).toBe(4);
  });
});

describe('downward push (D14: drops pass at once)', () => {
  it('a one-record dip reaches Blend with or without the window, as with no adapter', () => {
    for (const m of ['aegis-window', 'aegis-d1', 'raw']) {
      const x = v('downward-push', `down25-held1-${m}`);
      expect(x.oraclePriceUsd).toBeCloseTo(ctx.pool.refPriceUsd * 0.75, 12);
      expect(x.liquidatablePositions).toBe(ctx.portfolio.filter((p) => p.initialHealthFactor * 0.75 < 1).length);
      expect(Number(x.extra!['victimEquityLostUsd'])).toBeGreaterThan(0);
    }
  });

  it('holding the push longer only costs more', () => {
    const w = v('downward-push', 'down25-held12-aegis-window');
    expect(w.liquidatablePositions).toBe(v('downward-push', 'down25-held1-aegis-window').liquidatablePositions);
    expect(Number(w.extra!['attackerCostUsd'])).toBeCloseTo(Number(v('downward-push', 'down25-held1-aegis-window').extra!['attackerCostUsd']) * 12, 1);
    expect(w.extra!['heldSecs']).toBe(3600);
  });
});

describe('NAV moves with a stale ref_price', () => {
  it('a real drop passes at once and liquidates like D1 (D14)', () => {
    const w = v('nav-move', 'nav-drop-aegis-window');
    const d1 = v('nav-move', 'nav-drop-aegis-d1');
    expect(w.liquidatedPositions).toBe(d1.liquidatedPositions);
    expect(w.badDebtUsd).toBe(d1.badDebtUsd);
    expect(w.extra!['liquidationDelaySecs']).toBe(0);
    expect(d1.extra!['liquidationDelaySecs']).toBe(0);
    const series = sc('nav-move').series!;
    expect(series[0]!['dropAegisWindowUsd']).toBeCloseTo(ctx.pool.refPriceUsd * 0.7, 12);
    expect(series[0]!['dropAegisD1Usd']).toBeCloseTo(ctx.pool.refPriceUsd * 0.7, 12);
  });

  it('a rise beyond the hard band never halts the pool (D15): the old price, then the cap', () => {
    const r = v('nav-move', 'nav-rise-aegis-window');
    expect(r.oraclePriceUsd).toBe(ctx.pool.refPriceUsd);
    // ref steps of 50 bps an hour (D13): 1.25 / 1.2 needs 9 steps; 1.25 / 1.02 needs 41.
    expect(r.extra).toMatchObject({ poolHalted: 'no', oracleAfter24hUsd: report.pool.capPriceUsd, hoursUntilInBandViaRefSteps: 9, hoursUntilPriceUncappedViaRefSteps: 41, daysViaTimelockedQueue: 7 });
    // Within the window the old in-band price is used.
    expect(sc('nav-move').series![0]!['riseAegisWindowUsd']).toBe(ctx.pool.refPriceUsd);
  });
});

describe('interest accrual', () => {
  it('debt grows, and a frozen ref liquidates no fewer positions than an updated one', () => {
    const days = [30, 90, 180, 365];
    const debts = days.map((d) => Number(v('interest-accrual', `day${d}-ref-updated`).extra!['debtUsd']));
    for (let i = 1; i < debts.length; i++) expect(debts[i]!).toBeGreaterThan(debts[i - 1]!);
    expect(debts[3]!).toBeCloseTo(totalDebt(ctx.portfolio) * 1.08, 0);
    for (const d of days) {
      expect(v('interest-accrual', `day${d}-ref-frozen`).liquidatablePositions).toBeGreaterThanOrEqual(v('interest-accrual', `day${d}-ref-updated`).liquidatablePositions);
    }
    // A year at 4.5% NAV growth passes the 2% cap: the frozen ref clamps the price.
    expect(v('interest-accrual', 'day365-ref-frozen').oraclePriceUsd).toBe(report.pool.capPriceUsd);
    expect(v('interest-accrual', 'day365-ref-frozen').liquidatablePositions).toBeGreaterThan(0);
  });
});

describe('Blend auctions', () => {
  it('liquidate the same positions as the simple model, after a ramp of ledgers', () => {
    for (const d of [15, 30]) {
      const a = v('auction', `auction-drop${d}`);
      const simple = v('auction', `simple-drop${d}`);
      expect(a.liquidatablePositions).toBe(simple.liquidatablePositions);
      expect(a.liquidatedPositions + a.unfilledPositions).toBe(a.liquidatablePositions);
      const ledger = Number(a.extra!['averageFillLedger']);
      expect(ledger).toBeGreaterThan(0);
      expect(ledger).toBeLessThanOrEqual(400);
      expect(Number(a.extra!['averageFillMinutes'])).toBeCloseTo((ledger * 5) / 60, 1);
    }
    // Partial liquidations hand collateral back to the borrower.
    expect(Number(v('auction', 'auction-drop15').extra!['collateralReturnedTokens'])).toBeGreaterThan(0);
  });
});

describe('cascade', () => {
  it('runs through the adapter as without it: drops pass at once (D14)', () => {
    const w = v('cascade', 'cascade-aegis-window');
    const d1 = v('cascade', 'cascade-aegis-d1');
    const raw = v('cascade', 'cascade-raw');
    expect(d1.liquidatedPositions).toBe(raw.liquidatedPositions);
    expect(w.liquidatedPositions).toBe(raw.liquidatedPositions);
    expect(w.extra!['secondsUntilHalfLiquidated']).toBe(raw.extra!['secondsUntilHalfLiquidated']);
  });
});

describe('a real 25% fall in one day (D14)', () => {
  it('the adapter never loses the price and liquidations run hour by hour, as with no adapter', () => {
    const raw = v('crash', 'crash25-raw');
    expect(raw.liquidatedPositions).toBeGreaterThan(0);
    for (const m of ['aegis-window', 'aegis-d1']) {
      const x = v('crash', `crash25-${m}`);
      expect(x.extra!['hoursWithoutPrice']).toBe(0);
      expect(x.extra!['maxOracleGapPct']).toBeLessThan(1e-9);
      expect(x.liquidatedPositions).toBe(raw.liquidatedPositions);
      expect(x.badDebtUsd).toBe(raw.badDebtUsd);
      expect(x.oraclePriceUsd).toBeCloseTo(ctx.pool.refPriceUsd * 0.75, 12);
    }
    const series = sc('crash').series!;
    expect(series).toHaveLength(24);
    expect(series.every((r) => r['oraclePriceUsd'] !== null)).toBe(true);
  });
});

describe('backstop stress', () => {
  it('the risk engine sizes B_max within the backstop; a BLND drop eats into it', () => {
    // Jump-risk cap: a permanent freeze at B_max is fully covered at today's BLND price.
    expect(v('backstop-stress', 'blnd0-bmax')).toMatchObject({ badDebtUsd: report.pool.maxBorrowUsd, backstopCoverage: 1 });
    for (const d of [50, 80]) {
      const x = v('backstop-stress', `blnd${d}-bmax`);
      expect(Number(x.extra!['backstopLpUsd'])).toBeCloseTo(ctx.backstopUsd * (1 - d / 100) ** BLND_WEIGHT, 1);
      expect(x.backstopCoverage).toBeLessThan(1);
    }
    expect(v('backstop-stress', 'blnd80-bmax').backstopCoverage).toBeLessThan(v('backstop-stress', 'blnd50-bmax').backstopCoverage);
  });
});

describe('panel review scenarios (D16)', () => {
  const sc = (id: string) => report.scenarios.find((x) => x.id === id)!;
  const v = (id: string, vid: string) => sc(id).variants.find((x) => x.id === vid)!;

  it('ref-cut-usdc: a stolen ref-updater key can no longer value USDC debt at ~0', () => {
    expect(v('ref-cut-usdc', 'ref-cut-usdc-d16').extra?.['refMove']).toBe('FixedRefLocked');
    expect(Number(v('ref-cut-usdc', 'ref-cut-usdc-d16').extra?.['attackerBorrowUsd'])).toBeLessThanOrEqual(report.pool.maxBorrowUsd + 0.01);
    expect(Number(v('ref-cut-usdc', 'ref-cut-usdc-before').extra?.['attackerBorrowUsd'])).toBeCloseTo(report.pool.poolSizeUsd * report.pool.maxUtil, 0);
  });

  it('ref-cut-rwa: the cut is refused and nobody healthy becomes liquidatable', () => {
    expect(v('ref-cut-rwa', 'ref-cut-rwa-d16').extra?.['refMove']).toBe('RefBelowSource');
    expect(v('ref-cut-rwa', 'ref-cut-rwa-d16').extra?.['wronglyLiquidatable']).toBe(0);
    expect(Number(v('ref-cut-rwa', 'ref-cut-rwa-before').extra?.['wronglyLiquidatable'])).toBe(report.portfolio.positions);
  });

  it('dip-then-pin: the dip stands in for at most the window, not 24 h', () => {
    const d16 = Number(v('dip-then-pin', 'pin-d16').extra?.['secondsAtDipPrice']);
    const before = Number(v('dip-then-pin', 'pin-before').extra?.['secondsAtDipPrice']);
    expect(d16).toBeLessThanOrEqual(report.pool.windowSecs);
    expect(before).toBeGreaterThan(report.pool.windowSecs);
  });

  it('hold-in-band: borrowing stays bounded, liquidations are delayed, bad debt only past the c_factor margin', () => {
    const aegis8 = v('hold-in-band', 'in-band-aegis-8');
    const aegis40 = v('hold-in-band', 'in-band-aegis-40');
    expect(aegis8.oraclePriceUsd).toBeCloseTo(report.pool.capPriceUsd, 6);
    expect(aegis8.extra?.['latentBadDebtUsd']).toBe(0);
    expect(Number(aegis40.extra?.['latentBadDebtUsd'])).toBeGreaterThan(0);
    expect(aegis40.extra?.['event']).toBe('price_capped');
    // No adapter answers the held price itself: at least as many hidden.
    expect(Number(v('hold-in-band', 'in-band-raw-40').extra?.['hiddenUnderwater'])).toBeGreaterThanOrEqual(Number(aegis40.extra?.['hiddenUnderwater']));
  });
});

describe('NAV confirmation (D17)', () => {
  it('push-down-nav (D17): a pushed record is held at the NAV line until two thirds of the records confirm it', () => {
    const d16 = v('push-down-nav', 'push-nav-d16').extra!;
    const d17 = v('push-down-nav', 'push-nav-d17').extra!;
    expect(Number(d16['wronglyLiquidatableAtFirstRecord'])).toBeGreaterThan(0);
    expect(d17['wronglyLiquidatableAtFirstRecord']).toBe(0);
    expect(d17['wronglyLiquidatableWhileHeld']).toBe(0);
    // 12 records in the 3300 s span, ⅔ = 8 pushed records, 7 × 300 s after the first.
    expect(d17['recordsToPass']).toBe(8);
    expect(d17['secondsToPass']).toBe(2_100);
    // The held answer is under the reference: never above it.
    expect(v('push-down-nav', 'push-nav-d17').oraclePriceUsd!).toBeLessThan(report.pool.refPriceUsd);
  });

  it('nav-feed-fail (D17): only a lagging NAV delays a real fall; a wrong NAV feed gives D16 or a bounded line', () => {
    const e = (id: string) => v('nav-feed-fail', `nav-fail-${id}`).extra!;
    for (const id of ['d16', 'marked-down', 'cut', 'stale', 'missing']) expect(e(id)['liquidationDelaySecs'], id).toBe(0);
    expect(e('lagging')['liquidationDelaySecs']).toBe(2_100);
    expect(e('lagging')['liquidatedOncePassed']).toBe(e('d16')['liquidatedOncePassed']);
    for (const id of ['cut', 'stale', 'missing']) expect(e(id)['answerToOnePushUsd'], id).toBe(e('d16')['answerToOnePushUsd']);
    // Same answer, same outcome: a wrong NAV feed cannot add liquidations or bad debt to D16.
    for (const id of ['marked-down', 'cut', 'stale', 'missing']) {
      const x = v('nav-feed-fail', `nav-fail-${id}`);
      const d16 = v('nav-feed-fail', 'nav-fail-d16');
      expect([x.oraclePriceUsd, x.liquidatedPositions, x.badDebtUsd], id).toEqual([d16.oraclePriceUsd, d16.liquidatedPositions, d16.badDebtUsd]);
    }
    // A pumped NAV cannot lift the answer to a push above ref × (1 − disagree), so not above the cap.
    expect(Number(e('pumped')['answerToOnePushUsd'])).toBeLessThanOrEqual(report.pool.refPriceUsd * 0.97 + 1e-4);
    expect(Number(e('pumped')['answerToOnePushUsd'])).toBeLessThan(report.pool.capPriceUsd);
  });

  it('source-outage (D19): the standby answers through the outage, the NAV never decides alone', () => {
    const d17 = v('source-outage', 'd17');
    const honest = v('source-outage', 'd19-honest');
    const marked = v('source-outage', 'd19-marked-down');
    const wrong = v('source-outage', 'd19-wrong-nav');
    // D17: None after max_age, for the whole outage; nothing can be borrowed or withdrawn.
    expect(d17.oraclePriceUsd).toBeNull();
    expect(d17.extra!['secondsAnswered']).toBe(0);
    expect(d17.extra!['staleBorrowEdgeUsdPerToken']).toBe(0);
    // D19: answers the whole outage, at most the stored price (the ref), never above the cap.
    expect(honest.extra!['secondsAnswered']).toBe(5 * 3_600);
    expect(honest.oraclePriceUsd).toBeCloseTo(report.pool.refPriceUsd, 6);
    expect(honest.oraclePriceUsd!).toBeLessThan(report.pool.capPriceUsd);
    // It cannot see the fall: borrowing at the stored price has an edge, hence the runbook pause.
    expect(Number(honest.extra!['staleBorrowEdgeUsdPerToken'])).toBeGreaterThan(0);
    // A small NAV markdown is followed, within disagree.
    expect(marked.oraclePriceUsd!).toBeLessThan(honest.oraclePriceUsd!);
    expect(marked.oraclePriceUsd!).toBeGreaterThanOrEqual(report.pool.refPriceUsd * 0.97 - 1e-4);
    // A NAV that disagrees by more than disagree: None, exactly D17.
    expect([wrong.oraclePriceUsd, wrong.extra!['secondsAnswered']]).toEqual([d17.oraclePriceUsd, 0]);
  });
});
