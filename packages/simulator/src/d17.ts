/**
 * Scenarios for D17 (a NAV feed confirms a fall before it passes).
 *
 * - push-down-nav: the market stays at the reference; an attacker pushes the
 *   source down for k records. D16 passes the first record (D14); D17 answers
 *   the NAV line until ⅔ of the last `confirm_secs` of records are below it.
 * - nav-feed-fail: a real fall, with the NAV marked down, lagging, cut,
 *   stale, missing or pumped. Only a lagging NAV delays liquidations, by about
 *   the confirmation time; every failure of the NAV feed gives D16.
 */
import { capPrice, type AssetConfig } from './adapter.ts';
import type { SimConfig } from './config.ts';
import { fromOracleUnits, healthFactor, liquidationRound, oracleWithHistory, shiftLadder, type NavRecord, type PoolParams } from './model.ts';
import { round4, scenario, variant, type ScenarioResult, type SimContext, type VariantResult } from './scenarios.ts';

const MAX_RECORDS = 12;

export type NavConfirm = SimConfig['scenarios']['navConfirm'];

/** The pool's adapter config with the D17 NAV check on. `confirmSecs` is limited to what the adapter reads. */
export function withNavCheck(pool: PoolParams, nc: NavConfirm): AssetConfig {
  const maxConfirm = (MAX_RECORDS - 1) * pool.sourceResolutionSecs;
  return {
    ...pool.adapter,
    navCheck: { disagreeBps: nc.disagreeBps, confirmSecs: BigInt(Math.min(nc.confirmSecs, maxConfirm)), navMaxAgeSecs: BigInt(nc.navMaxAgeSecs) },
  };
}

/** Newest first: `k` records at `moved`, the rest at 1 (× the reference). */
function moved(k: number, factor: number): number[] {
  return Array.from({ length: MAX_RECORDS }, (_, i) => (i < k ? factor : 1));
}

function wronglyLiquidatable(ctx: SimContext, oracle: number | null, market: number): number {
  if (oracle === null) return 0;
  return ctx.portfolio.filter((p) => healthFactor(p, oracle, ctx.pool.cFactor) < 1 && healthFactor(p, market, ctx.pool.cFactor) >= 1).length;
}

export function pushDownNav(ctx: SimContext, nc: NavConfirm): ScenarioResult {
  const pool = ctx.pool;
  const res = pool.sourceResolutionSecs;
  const d17 = withNavCheck(pool, nc);
  const f = 1 - nc.pushDownPct / 100;
  const market = pool.refPriceUsd;
  const nav: NavRecord = { factor: 1, ageSecs: 3_600 };
  const series: Record<string, unknown>[] = [];
  let recordsToPass: number | null = null;
  let firstD16 = 0;
  let firstD17 = 0;
  let maxD17Wrong = 0;
  for (let k = 1; k <= MAX_RECORDS; k++) {
    const factors = moved(k, f);
    const o16 = oracleWithHistory('aegis', pool, factors, 0, pool.adapter, null);
    const o17 = oracleWithHistory('aegis', pool, factors, 0, d17, null, nav);
    const w16 = wronglyLiquidatable(ctx, o16, market);
    const w17 = wronglyLiquidatable(ctx, o17, market);
    if (k === 1) {
      firstD16 = w16;
      firstD17 = w17;
    }
    if (recordsToPass === null && o17 !== null && o16 !== null && Math.abs(o17 - o16) < 1e-12) recordsToPass = k;
    if (recordsToPass === null) maxD17Wrong = Math.max(maxD17Wrong, w17);
    series.push({ secondsHeld: (k - 1) * res, recordsPushed: k, d16OracleUsd: o16 === null ? null : round4(o16), d17OracleUsd: o17 === null ? null : round4(o17), d16WronglyLiquidatable: w16, d17WronglyLiquidatable: w17 });
  }
  const variants: VariantResult[] = [
    variant(ctx, {
      id: 'push-nav-d16',
      label: 'AegisFi adapter (D16): the first pushed record passes',
      oracle: 'aegis',
      oraclePriceUsd: (series[0]!['d16OracleUsd'] as number | null) ?? null,
      marketPriceUsd: market,
      liquidatablePositions: firstD16,
      liquidatedPositions: 0,
      blockedPositions: 0,
      unfilledPositions: 0,
      badDebtUsd: 0,
      extra: { wronglyLiquidatableAtFirstRecord: firstD16, recordsToPass: 1, secondsToPass: 0 },
    }),
    variant(ctx, {
      id: 'push-nav-d17',
      label: 'AegisFi adapter with the NAV check (D17)',
      oracle: 'aegis',
      oraclePriceUsd: (series[0]!['d17OracleUsd'] as number | null) ?? null,
      marketPriceUsd: market,
      liquidatablePositions: firstD17,
      liquidatedPositions: 0,
      blockedPositions: 0,
      unfilledPositions: 0,
      badDebtUsd: 0,
      extra: {
        wronglyLiquidatableAtFirstRecord: firstD17,
        wronglyLiquidatableWhileHeld: maxD17Wrong,
        recordsToPass,
        secondsToPass: recordsToPass === null ? null : (recordsToPass - 1) * res,
      },
    }),
  ];
  const confirm = Number(d17.navCheck!.confirmSecs);
  return scenario(
    'push-down-nav',
    `Downward push ${nc.pushDownPct}% against a NAV feed`,
    `The market and the NAV stay at the reference. An attacker pushes the source ${nc.pushDownPct}% down and keeps pushing, one record per ${res} s.`,
    [
      'D16 (and D14): the first pushed record passes at once; every borrower with a smaller margin than the push is liquidatable at the false price.',
      `D17: below min(NAV, ref) × (1 − ${nc.disagreeBps / 100}%) the adapter answers that line until at least ⅔ of the source records of the last ${confirm} s are below it. "recordsToPass" is how many consecutive records the attacker must push (and pay for) before the push reaches Blend.`,
      'The line is under the reference, so a borrower whose margin is smaller than the disagreement band can still be liquidated at the line; that is the price of a band wide enough for honest NAV/market spread (nav-watch).',
    ],
    variants,
    series,
  );
}

export function navFeedFail(ctx: SimContext, nc: NavConfirm): ScenarioResult {
  const pool = ctx.pool;
  const res = pool.sourceResolutionSecs;
  const d17 = withNavCheck(pool, nc);
  const f = 1 - nc.fallPct / 100;
  const market = pool.refPriceUsd * f;
  // sellAndConsume eats the ladder: every round gets its own copy.
  const ladder = () => shiftLadder(ctx.ladder, f);
  const capUsd = fromOracleUnits(capPrice(pool.adapter)!, pool.oracleDecimals);
  const cases: [string, string, AssetConfig, NavRecord | null][] = [
    ['d16', 'D16 (no NAV check)', pool.adapter, null],
    ['marked-down', 'NAV marked down with the market', d17, { factor: f, ageSecs: 600 }],
    ['lagging', 'NAV lagging (issuer distress, NAV not yet cut)', d17, { factor: 1, ageSecs: 3_600 }],
    ['cut', 'NAV feed cut to ~0 (compromised)', d17, { factor: 1e-6, ageSecs: 60 }],
    ['stale', 'NAV feed stale', d17, { factor: 1, ageSecs: nc.navMaxAgeSecs + 1 }],
    ['missing', 'NAV feed returns nothing', d17, null],
    ['pumped', 'NAV feed pumped 100×', d17, { factor: 100, ageSecs: 60 }],
  ];
  const variants: VariantResult[] = [];
  const series: Record<string, unknown>[] = [];
  for (let k = 1; k <= MAX_RECORDS; k++) {
    const row: Record<string, unknown> = { secondsAfterFall: (k - 1) * res };
    for (const [id, , config, nav] of cases) {
      const o = oracleWithHistory('aegis', pool, moved(k, f), 0, config, null, nav);
      row[`${id}OracleUsd`] = o === null ? null : round4(o);
    }
    series.push(row);
  }
  for (const [id, label, config, nav] of cases) {
    let delay: number | null = null;
    for (let k = 1; k <= MAX_RECORDS && delay === null; k++) {
      const o = oracleWithHistory('aegis', pool, moved(k, f), 0, config, null, nav);
      if (o !== null && o <= market + 1e-9) delay = (k - 1) * res;
    }
    const first = oracleWithHistory('aegis', pool, moved(1, f), 0, config, null, nav);
    const r = liquidationRound({ positions: ctx.portfolio, oraclePriceUsd: first, marketPriceUsd: market, ladder: ladder(), cFactor: pool.cFactor, liquidatorMargin: ctx.liquidatorMargin });
    const later = liquidationRound({ positions: ctx.portfolio, oraclePriceUsd: market, marketPriceUsd: market, ladder: ladder(), cFactor: pool.cFactor, liquidatorMargin: ctx.liquidatorMargin });
    // The same NAV feed, but the market at the reference and one record pushed
    // down: what the feed can make the adapter answer (a marked-down NAV would
    // be at the reference then).
    const pushNav = id === 'marked-down' ? { factor: 1, ageSecs: 600 } : nav;
    const pushed = oracleWithHistory('aegis', pool, moved(1, f), 0, config, null, pushNav);
    variants.push(
      variant(ctx, {
        id: `nav-fail-${id}`,
        label,
        oracle: 'aegis',
        oraclePriceUsd: first,
        marketPriceUsd: market,
        liquidatablePositions: r.liquidatable,
        liquidatedPositions: r.liquidated,
        blockedPositions: r.blocked,
        unfilledPositions: r.unfilled,
        badDebtUsd: r.badDebtUsd,
        extra: {
          liquidationDelaySecs: delay,
          liquidatedOncePassed: later.liquidated,
          answerToOnePushUsd: pushed === null ? null : round4(pushed),
        },
      }),
    );
  }
  return scenario(
    'nav-feed-fail',
    `A real ${nc.fallPct}% fall, and every way the NAV feed can be wrong`,
    `The market falls ${nc.fallPct}% and stays there. The NAV feed is marked down with it, lags, is cut, goes stale, answers nothing or is pumped.`,
    [
      'Marked down: the line follows the NAV, the fall passes at once, as in D16.',
      `Lagging: the fall is held at the line until ⅔ of the last ${Number(d17.navCheck!.confirmSecs)} s of records confirm it ("liquidationDelaySecs"); then liquidations run as in D16. This is D17's cost.`,
      'Cut, stale, missing: the line falls away or is not read; the adapter answers exactly as D16.',
      `Pumped: the line is min(NAV, ref) × (1 − disagree), never above the reference; "answerToOnePushUsd" stays below the cap (${round4(capUsd)} USD), so B_max is unchanged.`,
    ],
    variants,
    series,
  );
}

