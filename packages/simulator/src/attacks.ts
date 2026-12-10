/**
 * Scenarios added after the audit: the confirmation window (D11) and the
 * stored last good price (D15) against a breaker attack, a pump held above
 * the band for hours (D15), a downward push (which passes at once since D14),
 * a 25 % one-day crash, a NAV move with a stale ref_price,
 * interest accrual, Blend's Dutch auction, a liquidation cascade through a
 * DEX-fed source, and the backstop under a BLND drop.
 */
import {
  fillAuction,
  healthFactor,
  liquidationQuote,
  liquidationRound,
  oracleWithHistory,
  shiftLadder,
  totalDebt,
  withoutWindow,
  type OracleKind,
  type PoolParams,
  type Position,
  type StoredGood,
} from './model.ts';
import { round2, round4, scenario, variant, type ScenarioResult, type SimContext, type VariantResult } from './scenarios.ts';

const MAX_RECORDS = 12; // MAX_WINDOW_RECORDS, what the adapter reads from prices()

/** Records the adapter reads, newest first: `recent` at `f`, older ones at `older`. */
function records(recent: number, f: number, older = 1): number[] {
  return Array.from({ length: MAX_RECORDS }, (_, i) => (i < recent ? f : older));
}

export type Mode = 'aegis-window' | 'aegis-d1' | 'raw';

const MODES: [Mode, string][] = [
  ['aegis-window', 'AegisFi adapter, confirmation window (D11)'],
  ['aegis-d1', 'AegisFi adapter, no window (D1)'],
  ['raw', 'No adapter'],
];

/**
 * The price Blend sees. `stored` is the adapter's stored last good price
 * (D15): by default the newest older record at or below the hard band.
 */
function priceFor(mode: Mode, pool: PoolParams, factors: number[], stored: StoredGood | null | 'derive' = 'derive'): number | null {
  if (mode === 'raw') return oracleWithHistory('raw', pool, factors);
  return oracleWithHistory('aegis', pool, factors, 0, mode === 'aegis-d1' ? withoutWindow(pool.adapter) : pool.adapter, stored);
}

const kindOf = (m: Mode): OracleKind => (m === 'raw' ? 'raw' : 'aegis');
const windowSecs = (pool: PoolParams) => Number(pool.adapter.windowSecs);

// ---------------------------------------------------------------------------
// Breaker attack: pump the source to stop one's own liquidation
// ---------------------------------------------------------------------------

/**
 * Liquidations stopped while a push to `pushMultiple` is held for `holdRecords`
 * source records: a record counts when the oracle returns None, or when no
 * position that is underwater at the market is liquidatable at the oracle price.
 * `storedRead`: the honest price was read once before the push, so the adapter
 * stored it as its last good price (D15, normal operation); false is the worst
 * case of an adapter nobody read (window, then the cap).
 */
export function haltTimeline(ctx: SimContext, mode: Mode, f: number, pushMultiple: number, holdRecords: number, storedRead = true): { stoppedRecords: number; firstStoppedRecord: number | null } {
  const pool = ctx.pool;
  const underwater = ctx.portfolio.filter((p) => healthFactor(p, pool.refPriceUsd * f, pool.cFactor) < 1);
  let stoppedRecords = 0;
  let firstStoppedRecord: number | null = null;
  for (let k = 1; k <= holdRecords; k++) {
    const stored: StoredGood | null = storedRead ? { factor: f, ageSecs: k * pool.sourceResolutionSecs } : null;
    const oracle = priceFor(mode, pool, records(Math.min(k, MAX_RECORDS), pushMultiple, f), stored);
    const stopped = underwater.length > 0 && (oracle === null || !underwater.some((p) => healthFactor(p, oracle, pool.cFactor) < 1));
    if (stopped) {
      stoppedRecords++;
      firstStoppedRecord ??= k;
    }
  }
  return { stoppedRecords, firstStoppedRecord };
}

export function breakerAttack(ctx: SimContext, marketDropPct: number, pushMultiple: number, holdHours = 6): ScenarioResult {
  const pool = ctx.pool;
  const f = 1 - marketDropPct / 100;
  const variants: VariantResult[] = [];
  const honest = records(MAX_RECORDS, f);
  const attacked = [pushMultiple, ...honest.slice(1)];
  const push = ctx.pushCostUsd(pushMultiple);
  const recordsPerHour = 3600 / pool.sourceResolutionSecs;
  const holdRecords = Math.max(1, Math.round(holdHours * recordsPerHour));
  const cases: [string, string, Mode, number[]][] = [
    ['honest', 'No attack (baseline)', 'aegis-window', honest],
    ...MODES.map(([m, name]): [string, string, Mode, number[]] => [`attack-${m}`, `Source pumped ${pushMultiple}× · ${name}`, m, attacked]),
  ];
  for (const [id, label, mode, factors] of cases) {
    const oracle = priceFor(mode, pool, factors);
    const r = liquidationRound({ positions: ctx.portfolio, oraclePriceUsd: oracle, marketPriceUsd: pool.refPriceUsd * f, ladder: shiftLadder(ctx.ladder, f), cFactor: pool.cFactor, liquidatorMargin: ctx.liquidatorMargin });
    const underwater = ctx.portfolio.filter((p) => healthFactor(p, pool.refPriceUsd * f, pool.cFactor) < 1).length;
    variants.push(
      variant(ctx, {
        id: `breaker-${id}`,
        label,
        oracle: kindOf(mode),
        oraclePriceUsd: oracle,
        marketPriceUsd: pool.refPriceUsd * f,
        liquidatablePositions: r.liquidatable,
        liquidatedPositions: r.liquidated,
        blockedPositions: r.blocked,
        unfilledPositions: r.unfilled,
        badDebtUsd: r.badDebtUsd,
        extra: {
          underwaterAtMarket: underwater,
          escapedLiquidation: underwater - r.liquidated,
          pushCostPerRecordUsd: id === 'honest' || push === null ? null : round2(push),
          holdCostPerHourUsd: id === 'honest' || push === null ? null : round2(push * recordsPerHour),
          ...(id === 'honest'
            ? {}
            : (() => {
                const t = haltTimeline(ctx, mode, f, pushMultiple, holdRecords);
                return {
                  holdSecs: holdRecords * pool.sourceResolutionSecs,
                  liquidationsStoppedSecs: t.stoppedRecords * pool.sourceResolutionSecs,
                  liquidationsStoppedAfterSecs: t.firstStoppedRecord === null ? null : (t.firstStoppedRecord - 1) * pool.sourceResolutionSecs,
                };
              })()),
        },
      }),
    );
  }
  return scenario(
    'breaker-attack',
    `Breaker attack: the source pumped ${pushMultiple}× to stop liquidations`,
    `The market and an honest source have fallen ${marketDropPct}% (inside the lower band), so some borrowers are liquidatable. One of them pushes the source above the hard band to stop their own liquidation (audit finding: the upper breaker as a griefing tool).`,
    [
      `A price above the hard band never returns None (D15). The adapter answers with the last good price: the newest record at or below the band of the last ${windowSecs(pool)} s (D11) or the price the keeper last stored with poke (D16), up to 24 h old; with neither, the cap. Liquidations go on at the honest price.`,
      'Without the window the stored last good price alone gives the same answer; the keeper poked the honest record before the push.',
      'Without the adapter the pumped price makes every position look healthy, and borrowing stays open at it.',
      `Holding the push costs one push per source record (${pool.sourceResolutionSecs} s); arbitrage reverting the price in between is not modelled.`,
      `Halt timeline: the push is held for ${holdHours} h (${holdRecords} records). liquidationsStoppedSecs counts the records at which the oracle returns None or no borrower who is underwater at the market can be liquidated at the oracle price; liquidationsStoppedAfterSecs is when that starts. The honest price was read once before the push (normal operation); the hold-above-band scenario also shows an adapter nobody read.`,
    ],
    variants,
  );
}

// ---------------------------------------------------------------------------
// Downward push: liquidate healthy positions with a short dip
// ---------------------------------------------------------------------------

export function downwardPush(ctx: SimContext, pushDownPct: number, heldRecords: number[]): ScenarioResult {
  const pool = ctx.pool;
  const f = 1 - pushDownPct / 100;
  const cost = ctx.pushDownCostUsd(f);
  const variants: VariantResult[] = [];
  for (const held of heldRecords) {
    for (const [mode, name] of MODES) {
      const factors = records(held, f);
      const oracle = priceFor(mode, pool, factors);
      // Healthy at the market (ref): a liquidation here only transfers the victim's equity.
      let liquidatable = 0;
      let victimLoss = 0;
      if (oracle !== null) {
        for (const p of ctx.portfolio) {
          if (healthFactor(p, oracle, pool.cFactor) >= 1) continue;
          liquidatable++;
          const q = liquidationQuote(p, oracle, pool.cFactor);
          if (q) victimLoss += Math.max(0, q.lotTokens * pool.refPriceUsd - q.bidUsd);
        }
      }
      variants.push(
        variant(ctx, {
          id: `down${pushDownPct}-held${held}-${mode}`,
          label: `−${pushDownPct}% for ${held} record(s) · ${name}`,
          oracle: kindOf(mode),
          oraclePriceUsd: oracle,
          marketPriceUsd: pool.refPriceUsd,
          liquidatablePositions: liquidatable,
          liquidatedPositions: liquidatable,
          blockedPositions: 0,
          unfilledPositions: 0,
          badDebtUsd: 0,
          extra: {
            heldSecs: held * pool.sourceResolutionSecs,
            victimEquityLostUsd: round2(victimLoss),
            attackerCostUsd: cost === null ? null : round2(cost * held),
          },
        }),
      );
    }
  }
  return scenario(
    'downward-push',
    `Downward push: the source pushed ${pushDownPct}% down`,
    'The market is at the reference price and every position is healthy. An attacker pushes the source down for a number of records to liquidate borrowers at a false price and take the liquidation discount.',
    [
      `Drops pass at once (D14): below the lower band (${pool.adapter.lowBandBps / 100}%) the adapter returns the pushed price unchanged and emits price_below_band for the monitor. The window covers only the upper side, so with or without it a one-record push reaches Blend. The risk engine measures this cost (D12).`,
      'Victim loss: the lot Blend would auction at the false price, valued at the market, minus the debt it repays (user_liquidation_auction.rs sizing).',
      'Attack cost: the cheapest venue\'s net cost of one push down, paid again for every record held.',
    ],
    variants,
  );
}

// ---------------------------------------------------------------------------
// NAV moves while ref_price is stale
// ---------------------------------------------------------------------------

export function navMove(ctx: SimContext, dropPct: number, risePct: number): ScenarioResult {
  const pool = ctx.pool;
  const a = pool.adapter;
  const res = pool.sourceResolutionSecs;
  const variants: VariantResult[] = [];
  // A real drop: how long until the adapter passes it, and what is liquidated then.
  const fDrop = 1 - dropPct / 100;
  const series: Record<string, unknown>[] = [];
  let delaySecs: number | null = null;
  for (let k = 0; k <= MAX_RECORDS + 1; k++) {
    const factors = records(Math.min(MAX_RECORDS, k + 1), fDrop);
    const window = priceFor('aegis-window', pool, factors);
    const rise = priceFor('aegis-window', pool, records(Math.min(MAX_RECORDS, k + 1), 1 + risePct / 100));
    series.push({ secondsAfterMove: k * res, dropAegisWindowUsd: window, dropAegisD1Usd: priceFor('aegis-d1', pool, factors), riseAegisWindowUsd: rise });
    if (delaySecs === null && window !== null && window <= pool.refPriceUsd * fDrop + 1e-12) delaySecs = k * res;
  }
  for (const [mode, name] of MODES) {
    const factors = records(MAX_RECORDS, fDrop);
    const oracle = priceFor(mode, pool, factors);
    const r = liquidationRound({ positions: ctx.portfolio, oraclePriceUsd: oracle, marketPriceUsd: pool.refPriceUsd * fDrop, ladder: shiftLadder(ctx.ladder, fDrop), cFactor: pool.cFactor, liquidatorMargin: ctx.liquidatorMargin });
    variants.push(
      variant(ctx, {
        id: `nav-drop-${mode}`,
        label: `NAV −${dropPct}% · ${name}`,
        oracle: kindOf(mode),
        oraclePriceUsd: oracle,
        marketPriceUsd: pool.refPriceUsd * fDrop,
        liquidatablePositions: r.liquidatable,
        liquidatedPositions: r.liquidated,
        blockedPositions: r.blocked,
        unfilledPositions: r.unfilled,
        badDebtUsd: r.badDebtUsd,
        extra: { liquidationDelaySecs: mode === 'aegis-window' ? delaySecs : 0 },
      }),
    );
  }
  // A real rise beyond the hard band: the adapter answers with the old price
  // (its stored last good price, D15) for up to 24 h, then the cap. Never None.
  const fRise = 1 + risePct / 100;
  const step = a.maxRefStepBps / 10_000;
  // Ref steps needed, each one min_ref_interval_secs apart (D13), in hours.
  const stepHours = Number(a.minRefIntervalSecs) / 3600;
  const hoursTo = (target: number) => (target <= 1 ? 0 : step > 0 ? Math.ceil(Math.log(target) / Math.log(1 + step)) * stepHours : null);
  const oracleRise = priceFor('aegis-window', pool, records(MAX_RECORDS, fRise), { factor: 1, ageSecs: MAX_RECORDS * res });
  const oracleRiseAfterDay = priceFor('aegis-window', pool, records(MAX_RECORDS, fRise), { factor: 1, ageSecs: 86_400 });
  variants.push(
    variant(ctx, {
      id: 'nav-rise-aegis-window',
      label: `NAV +${risePct}%, ref not updated · AegisFi adapter`,
      oracle: 'aegis',
      oraclePriceUsd: oracleRise,
      marketPriceUsd: pool.refPriceUsd * fRise,
      liquidatablePositions: 0,
      liquidatedPositions: 0,
      blockedPositions: 0,
      unfilledPositions: 0,
      badDebtUsd: 0,
      extra: {
        poolHalted: oracleRise === null || oracleRiseAfterDay === null ? 'yes' : 'no',
        oracleAfter24hUsd: oracleRiseAfterDay,
        hoursUntilInBandViaRefSteps: hoursTo(fRise / (1 + a.hardBandBps / 10_000)),
        hoursUntilPriceUncappedViaRefSteps: hoursTo(fRise / (1 + a.capBps / 10_000)),
        daysViaTimelockedQueue: 7,
      },
    }),
  );
  return scenario(
    'nav-move',
    `NAV moves −${dropPct}% / +${risePct}% with a stale ref_price`,
    'The token\'s real value moves and the market and source follow, but ref_price is not updated yet. A drop must pass so liquidations work; a rise beyond the hard band is held back without halting the pool.',
    [
      'A drop passes at once, unchanged (D14), and the ref updater can lower ref_price at once by any amount.',
      `A rise beyond the hard band is answered with the old price (the last good price, D15) for up to 24 h, then with the cap; the pool never halts. The price follows the rise once ref_price catches up: max_ref_step_bps ${a.maxRefStepBps} once per ${stepHours} h by the ref updater (D13), or the 7-day queue (D10).`,
      'The series shows the price the adapter returns after the move, one row per source record.',
    ],
    variants,
    series,
  );
}

// ---------------------------------------------------------------------------
// NAV drift, then a drop, while the ref updater steps ref_price (D13)
// ---------------------------------------------------------------------------

/**
 * The NAV accrues `dailyGrowthPct` a day for `days`, then falls `dropPct` at
 * once; the market and the source follow it. The ref updater moves ref_price
 * toward the NAV by at most `max_ref_step_bps` once per `min_ref_interval_secs`,
 * with no timelock. Compared with a ref that could only move through the 7-day
 * queue, and with no adapter: does the pool ever lose its price, and are the
 * positions that are underwater at the market liquidatable at the oracle price?
 */
export function navDriftThenDrop(ctx: SimContext, days: number, dailyGrowthPct: number, dropPct: number): ScenarioResult {
  const pool = ctx.pool;
  const a = pool.adapter;
  const step = a.maxRefStepBps / 10_000;
  const intervalSecs = Number(a.minRefIntervalSecs);
  const res = pool.sourceResolutionSecs;
  const g = dailyGrowthPct / 100;
  // The adapter price with ref_price at `ref` (relative to the initial ref) and the
  // source at `nav` for the newest `recent` records, `before` for the older ones.
  const adapterAt = (ref: number, nav: number, recent = MAX_RECORDS, before = nav): number | null => {
    const config = { ...a, refPrice: BigInt(Math.round(Number(a.refPrice) * ref)) };
    return oracleWithHistory('aegis', pool, records(recent, nav / ref, before / ref), 0, config);
  };
  // One ref update: toward the NAV, at most one step.
  const stepToward = (ref: number, nav: number) => (nav >= ref ? Math.min(nav, ref * (1 + step)) : Math.max(nav, ref * (1 - step)));
  const series: Record<string, unknown>[] = [];
  let tracked = 1;
  let navBefore = 1;
  let maxGapPct = 0;
  let hoursWithoutPrice = 0;
  let pricesMatchMarket = true;
  for (let d = 0; d <= days; d++) {
    const nav = (1 + g) ** d;
    tracked = stepToward(tracked, nav);
    const pTracked = adapterAt(tracked, nav);
    const pLocked = adapterAt(1, nav);
    if (pTracked === null) hoursWithoutPrice += 24;
    else maxGapPct = Math.max(maxGapPct, Math.abs(pTracked / (pool.refPriceUsd * nav) - 1) * 100);
    series.push({ phase: 'drift', day: d, hour: 0, navUsd: round4(pool.refPriceUsd * nav), refUsd: round4(pool.refPriceUsd * tracked), adapterUsd: pTracked === null ? null : round4(pTracked), refLockedUsd: round4(pool.refPriceUsd), adapterLockedUsd: pLocked === null ? null : round4(pLocked) });
    navBefore = nav;
  }
  const navDrop = navBefore * (1 - dropPct / 100);
  const marketUsd = pool.refPriceUsd * navDrop;
  const hours = Math.max(1, Math.ceil(intervalSecs / 3600));
  let catchUpHours: number | null = null;
  let priceAtDrop: { tracked: number | null; locked: number | null } = { tracked: null, locked: null };
  for (let h = 0; h <= 24; h++) {
    // The ref updater acts once per interval after the drop is published.
    if (h > 0 && h % hours === 0) tracked = stepToward(tracked, navDrop);
    const recent = Math.min(MAX_RECORDS, Math.floor((h * 3600) / res) + 1);
    const pTracked = adapterAt(tracked, navDrop, recent, navBefore);
    const pLocked = adapterAt(1, navDrop, recent, navBefore);
    if (h === 0) priceAtDrop = { tracked: pTracked, locked: pLocked };
    if (pTracked === null) hoursWithoutPrice += 1;
    if (pTracked === null || Math.abs(pTracked / marketUsd - 1) > 1e-9) pricesMatchMarket = false;
    if (catchUpHours === null && Math.abs(tracked - navDrop) < 1e-12) catchUpHours = h;
    series.push({ phase: 'drop', day: days + 1, hour: h, navUsd: round4(marketUsd), refUsd: round4(pool.refPriceUsd * tracked), adapterUsd: pTracked === null ? null : round4(pTracked), refLockedUsd: round4(pool.refPriceUsd), adapterLockedUsd: pLocked === null ? null : round4(pLocked) });
  }
  // Liquidations one window after the drop, when the confirmation window has passed it.
  const settled = (ref: number) => adapterAt(ref, navDrop, MAX_RECORDS, navBefore);
  const cases: [string, string, OracleKind, number | null][] = [
    ['nav-drift-ref-steps', `Ref stepped ≤ ${a.maxRefStepBps} bps every ${intervalSecs / 3600} h (D13) · AegisFi adapter`, 'aegis', settled(tracked)],
    ['nav-drift-ref-locked', 'Ref only through the 7-day queue · AegisFi adapter', 'aegis', settled(1)],
    ['nav-drift-raw', 'No adapter', 'raw', marketUsd],
  ];
  const underwater = ctx.portfolio.filter((p) => healthFactor(p, marketUsd, pool.cFactor) < 1).length;
  const variants = cases.map(([id, label, oracle, price]) => {
    const r = liquidationRound({ positions: ctx.portfolio, oraclePriceUsd: price, marketPriceUsd: marketUsd, ladder: shiftLadder(ctx.ladder, navDrop), cFactor: pool.cFactor, liquidatorMargin: ctx.liquidatorMargin });
    return variant(ctx, {
      id,
      label,
      oracle,
      oraclePriceUsd: price,
      marketPriceUsd: marketUsd,
      liquidatablePositions: r.liquidatable,
      liquidatedPositions: r.liquidated,
      blockedPositions: r.blocked,
      unfilledPositions: r.unfilled,
      badDebtUsd: r.badDebtUsd,
      extra: {
        underwaterAtMarket: underwater,
        ...(id === 'nav-drift-ref-steps'
          ? { hoursWithoutPrice, pricesMatchMarket: pricesMatchMarket ? 'yes' : 'no', refCatchUpHours: catchUpHours, maxDriftGapPct: round4(maxGapPct), priceRightAfterDropUsd: priceAtDrop.tracked === null ? null : round4(priceAtDrop.tracked) }
          : id === 'nav-drift-ref-locked'
            ? { refDaysBehind: 7, priceRightAfterDropUsd: priceAtDrop.locked === null ? null : round4(priceAtDrop.locked) }
            : {}),
      },
    });
  });
  return scenario(
    'nav-drift',
    `NAV +${dailyGrowthPct}%/day for ${days} days, then −${dropPct}% in a day, ref_price stepped (D13)`,
    'A real NAV path: slow accrual, then a sudden fall. The ref updater follows the NAV in capped steps with no timelock, so the adapter keeps returning a price and liquidations keep working while ref_price catches up.',
    [
      `ref_price moves toward the NAV by at most max_ref_step_bps ${a.maxRefStepBps} once per min_ref_interval_secs ${intervalSecs} s; step size and interval change only through the 7-day queue.`,
      'The market and the source follow the NAV; the source has one record per resolution, the drop starts at hour 0 of the last day.',
      'Liquidations are counted one confirmation window after the drop, against the same synthetic portfolio as every scenario (HF ≥ 1.05, so a fall this small puts no one under). What matters is that the adapter never loses its price and returns the market price, so any position that does go under stays liquidatable.',
    ],
    variants,
    series,
  );
}

// ---------------------------------------------------------------------------
// Interest accrual and NAV growth
// ---------------------------------------------------------------------------

export function interestAccrual(ctx: SimContext, borrowAprPct: number, navAprPct: number, days: number[]): ScenarioResult {
  const pool = ctx.pool;
  const variants: VariantResult[] = [];
  const series: Record<string, unknown>[] = [];
  for (const d of days) {
    const debtFactor = (1 + borrowAprPct / 100) ** (d / 365);
    const nav = (1 + navAprPct / 100) ** (d / 365);
    const positions: Position[] = ctx.portfolio.map((p) => ({ ...p, debtUsd: p.debtUsd * debtFactor }));
    const row: Record<string, unknown> = { days: d, navUsd: round4(pool.refPriceUsd * nav), debtFactor: round4(debtFactor) };
    for (const [mode, label] of [
      ['ref-updated', 'ref_price follows the NAV'],
      ['ref-frozen', 'ref_price never updated'],
    ] as const) {
      // Updated: ref = NAV, so the source is in band at the reference. Frozen: the source runs away from ref.
      const oracle = mode === 'ref-updated' ? pool.refPriceUsd * nav : oracleWithHistory('aegis', pool, records(MAX_RECORDS, nav));
      const r = liquidationRound({ positions, oraclePriceUsd: oracle, marketPriceUsd: pool.refPriceUsd * nav, ladder: shiftLadder(ctx.ladder, nav), cFactor: pool.cFactor, liquidatorMargin: ctx.liquidatorMargin });
      row[`${mode}OracleUsd`] = oracle === null ? null : round4(oracle);
      row[`${mode}Liquidatable`] = r.liquidatable;
      variants.push(
        variant(ctx, {
          id: `day${d}-${mode}`,
          label: `Day ${d} · ${label}`,
          oracle: 'aegis',
          oraclePriceUsd: oracle,
          marketPriceUsd: pool.refPriceUsd * nav,
          liquidatablePositions: r.liquidatable,
          liquidatedPositions: r.liquidated,
          blockedPositions: r.blocked,
          unfilledPositions: r.unfilled,
          badDebtUsd: r.badDebtUsd,
          extra: { debtUsd: round2(totalDebt(positions)), minHealthFactor: oracle === null ? null : round4(Math.min(...positions.map((p) => healthFactor(p, oracle, pool.cFactor)))) },
        }),
      );
    }
    series.push(row);
  }
  return scenario(
    'interest-accrual',
    `Interest at ${borrowAprPct}% APR, NAV growing ${navAprPct}% a year`,
    'Debt grows with the USDC borrow rate and the token\'s NAV grows with its yield. Health factors drift; the question is when positions become liquidatable with and without regular ref_price updates.',
    [
      'No market moves other than the NAV drift; nobody repays or tops up.',
      'Frozen ref: once the NAV passes the cap the adapter clamps the price to the cap; beyond the hard band it answers with the last good price for up to 24 h, then the cap (D15), and never halts.',
      'Borrow APR is an input, not Blend\'s rate curve.',
    ],
    variants,
    series,
  );
}

// ---------------------------------------------------------------------------
// Blend's Dutch auction
// ---------------------------------------------------------------------------

export function auctionDynamics(ctx: SimContext, dropsPct: number[], ledgerSecs: number): ScenarioResult {
  const pool = ctx.pool;
  const variants: VariantResult[] = [];
  for (const d of dropsPct) {
    const f = 1 - d / 100;
    const price = pool.refPriceUsd * f;
    const ladder = shiftLadder(ctx.ladder, f);
    const sorted = [...ctx.portfolio].sort((a, b) => b.debtUsd / b.collateralTokens - a.debtUsd / a.collateralTokens);
    let liquidatable = 0;
    let filled = 0;
    let unfilled = 0;
    let partial = 0;
    let bad = 0;
    let returned = 0;
    const blocks: number[] = [];
    for (const p of sorted) {
      if (healthFactor(p, price, pool.cFactor) >= 1) continue;
      liquidatable++;
      const q = liquidationQuote(p, price, pool.cFactor);
      if (!q) {
        unfilled++;
        bad += p.debtUsd;
        continue;
      }
      const fill = fillAuction(q, ladder, ctx.liquidatorMargin);
      if (fill.block === null) {
        unfilled++;
        if (q.full) bad += p.debtUsd;
        continue;
      }
      filled++;
      blocks.push(fill.block);
      if (!q.full) partial++;
      const collateralLeft = p.collateralTokens - fill.lotTokens;
      const debtLeft = p.debtUsd - fill.repaidUsd;
      if (collateralLeft <= 1e-9 && debtLeft > 1e-9) bad += debtLeft; // no collateral left: Blend's bad-debt path
      else returned += collateralLeft;
    }
    const avg = blocks.length ? blocks.reduce((a, b) => a + b, 0) / blocks.length : null;
    const simple = liquidationRound({ positions: ctx.portfolio, oraclePriceUsd: price, marketPriceUsd: price, ladder: shiftLadder(ctx.ladder, f), cFactor: pool.cFactor, liquidatorMargin: ctx.liquidatorMargin });
    variants.push(
      variant(ctx, {
        id: `auction-drop${d}`,
        label: `−${d}% · Blend auction`,
        oracle: 'aegis',
        oraclePriceUsd: price,
        marketPriceUsd: price,
        liquidatablePositions: liquidatable,
        liquidatedPositions: filled,
        blockedPositions: 0,
        unfilledPositions: unfilled,
        badDebtUsd: bad,
        extra: {
          partialLiquidations: partial,
          averageFillLedger: avg === null ? null : round2(avg),
          averageFillMinutes: avg === null ? null : round2((avg * ledgerSecs) / 60),
          maxFillLedger: blocks.length ? Math.max(...blocks) : null,
          collateralReturnedTokens: round2(returned),
        },
      }),
      variant(ctx, {
        id: `simple-drop${d}`,
        label: `−${d}% · seize-all model (other scenarios)`,
        oracle: 'aegis',
        oraclePriceUsd: price,
        marketPriceUsd: price,
        liquidatablePositions: simple.liquidatable,
        liquidatedPositions: simple.liquidated,
        blockedPositions: 0,
        unfilledPositions: simple.unfilled,
        badDebtUsd: simple.badDebtUsd,
      }),
    );
  }
  return scenario(
    'auction',
    'Blend v2 liquidation auctions',
    'The same gap moves as the price-drop scenario, with Blend\'s own auction instead of seizing all collateral: the liquidator asks for the largest valid share, and fills at the first ledger where the scaled lot sells for the scaled bid plus margin.',
    [
      'Lot grows 0.5% per ledger for 200 ledgers, then the bid falls 0.5% per ledger (auction.rs:212-226).',
      'Lot sizing: incentive 1 + (1 − c_factor) / 2; partial liquidations leave HF in [1.03, 1.15] (user_liquidation_auction.rs).',
      `One ledger ≈ ${ledgerSecs} s. The price does not move during the auction; positions left partly liquidated are not auctioned again.`,
    ],
    variants,
  );
}

// ---------------------------------------------------------------------------
// Liquidation cascade through a DEX-fed source
// ---------------------------------------------------------------------------

export function cascade(ctx: SimContext, dropPct: number, maxRounds: number, depthFactor = 1): ScenarioResult {
  const pool = ctx.pool;
  const variants: VariantResult[] = [];
  const series: Record<string, unknown>[] = [];
  for (const [mode, name] of MODES) {
    const ladder = shiftLadder(ctx.ladder, 1, depthFactor);
    let positions = ctx.portfolio;
    let market = 1 - dropPct / 100;
    // The source's records, newest first (before the drop: the reference).
    const history: number[] = records(0, 1);
    let liquidatable = 0;
    let liquidated = 0;
    let unfilled = 0;
    let bad = 0;
    let rounds = 0;
    let quiet = 0;
    let halfAt: number | null = null;
    let lastOracle: number | null = null;
    // The first sell-off happens at the dropped price: shift the book there once.
    for (const l of ladder) l.price *= market;
    for (let k = 0; k < maxRounds; k++) {
      history.unshift(market);
      history.length = MAX_RECORDS;
      const oracle = priceFor(mode, pool, history);
      lastOracle = oracle;
      const before = ladder.map((l) => l.amount);
      const r = liquidationRound({ positions, oraclePriceUsd: oracle, marketPriceUsd: pool.refPriceUsd * market, ladder, cFactor: pool.cFactor, liquidatorMargin: ctx.liquidatorMargin });
      series.push({ mode, round: k, marketPriceUsd: round4(pool.refPriceUsd * market), oraclePriceUsd: oracle === null ? null : round4(oracle), liquidated: r.liquidated });
      positions = r.remaining;
      liquidatable += r.liquidatable;
      liquidated += r.liquidated;
      unfilled += r.unfilled;
      bad += r.badDebtUsd;
      rounds = k + 1;
      if (halfAt === null && liquidated * 2 >= ctx.portfolio.length) halfAt = k * pool.sourceResolutionSecs;
      // The DEX price after the sales: the lowest level that traded (the source reads trades).
      const touched = ladder.filter((l, i) => l.amount < before[i]!);
      if (touched.length === 0) {
        // Nothing traded: stop once the window has seen this price long enough to pass it.
        if (++quiet > MAX_RECORDS) break;
        continue;
      }
      quiet = 0;
      market = Math.min(...touched.map((l) => l.price)) / pool.refPriceUsd;
    }
    variants.push(
      variant(ctx, {
        id: `cascade-${mode}`,
        label: `−${dropPct}% then sell-offs · ${name}`,
        oracle: kindOf(mode),
        oraclePriceUsd: lastOracle,
        marketPriceUsd: pool.refPriceUsd * market,
        liquidatablePositions: liquidatable,
        liquidatedPositions: liquidated,
        blockedPositions: 0,
        unfilledPositions: unfilled,
        badDebtUsd: bad,
        extra: { rounds, finalMarketFactor: round4(market), depthFactor, secondsUntilHalfLiquidated: halfAt },
      }),
    );
  }
  return scenario(
    'cascade',
    `Liquidation cascade after a ${dropPct}% drop`,
    'The source prices the token from DEX trades (like Reflector\'s DEX feed). Each round of liquidations sells into the book; the next source record is the lowest price that traded, which can make more positions liquidatable.',
    [
      `One round per source record (${pool.sourceResolutionSecs} s); the book keeps ${round4(depthFactor * 100)}% of its measured depth and does not refill between rounds (worst case).`,
      'Drops pass at once with or without the window (D14), so the cascade runs as fast through the adapter as without it: the adapter never stands between a real fall and its liquidations.',
      `At most ${maxRounds} rounds.`,
    ],
    variants,
    series,
  );
}

// ---------------------------------------------------------------------------
// Backstop under a BLND drop
// ---------------------------------------------------------------------------

/**
 * Comet is a Balancer-v1 style 80/20 weighted pool: with arbitrage, the LP's
 * value scales with the BLND price to the power of its weight.
 */
export const BLND_WEIGHT = 0.8;

export function backstopStress(ctx: SimContext, b: { blnd: number; usdc: number; blndPriceUsd: number }, blndDropsPct: number[], maxBorrowUsd: number): ScenarioResult {
  const variants: VariantResult[] = [];
  const lpUsd = b.blnd * b.blndPriceUsd + b.usdc;
  const debt = totalDebt(ctx.portfolio);
  for (const d of blndDropsPct) {
    const backstop = lpUsd * (1 - d / 100) ** BLND_WEIGHT;
    const c: SimContext = { ...ctx, backstopUsd: backstop };
    for (const [id, label, badDebt] of [
      ['portfolio', 'freeze of the portfolio', debt],
      ['bmax', 'freeze at B_max (cap fully used)', maxBorrowUsd],
    ] as const) {
      variants.push(
        variant(c, {
          id: `blnd${d}-${id}`,
          label: `BLND −${d}% · ${label}`,
          oracle: 'aegis',
          oraclePriceUsd: ctx.pool.refPriceUsd,
          marketPriceUsd: ctx.pool.refPriceUsd,
          liquidatablePositions: 0,
          liquidatedPositions: 0,
          blockedPositions: 0,
          unfilledPositions: 0,
          badDebtUsd: badDebt,
          extra: { backstopLpUsd: round2(backstop) },
        }),
      );
    }
  }
  return scenario(
    'backstop-stress',
    'Backstop when BLND falls',
    'A permanent freeze or clawback turns all RWA-backed debt into bad debt (jump risk). The risk engine sizes the supply cap so that B_max fits the backstop; this checks how much of that cover is left when BLND falls.',
    [
      `The backstop is the BLND:USDC 80/20 LP: its value scales with (BLND price)^${BLND_WEIGHT} under arbitrage.`,
      'B_max = supply_cap × cap price × c_factor, the most that can be borrowed against the RWA.',
      'Queued backstop withdrawals are ignored: the whole deposit is assumed to stay.',
    ],
    variants,
  );
}


// ---------------------------------------------------------------------------
// Pump held above the band for hours (D15)
// ---------------------------------------------------------------------------

/**
 * The market and an honest source have fallen `marketDropPct`, so some
 * borrowers are underwater. One of them holds the source at `pushMultiple`
 * (above the hard band) for `hours`, one record per source resolution. At
 * every record: what price Blend sees, and how many underwater borrowers can
 * be liquidated. Three adapter states: the honest price was read before the
 * push (normal operation, stored last good price), nobody read the adapter
 * (window, then the cap), and no adapter.
 */
export function holdAboveBand(ctx: SimContext, marketDropPct: number, pushMultiple: number, hours: number): ScenarioResult {
  const pool = ctx.pool;
  const f = 1 - marketDropPct / 100;
  const res = pool.sourceResolutionSecs;
  const holdRecords = Math.max(1, Math.round((hours * 3600) / res));
  const market = pool.refPriceUsd * f;
  const underwater = ctx.portfolio.filter((p) => healthFactor(p, market, pool.cFactor) < 1);
  const cases: [string, string, Mode, boolean][] = [
    ['aegis-read', 'AegisFi adapter · honest price poked before the push', 'aegis-window', true],
    ['aegis-unread', 'AegisFi adapter · nobody poked it before the push', 'aegis-window', false],
    ['raw', 'No adapter', 'raw', false],
  ];
  const series: Record<string, unknown>[] = [];
  const perCase = new Map<string, { none: number; minLiq: number; maxLiq: number; stopped: number; first: number | null; maxOracle: number }>();
  for (const [id] of cases) perCase.set(id, { none: 0, minLiq: Number.POSITIVE_INFINITY, maxLiq: 0, stopped: 0, first: null, maxOracle: 0 });
  for (let k = 1; k <= holdRecords; k++) {
    const row: Record<string, unknown> = { secondsIntoHold: k * res };
    for (const [id, , mode, read] of cases) {
      const stored: StoredGood | null = read ? { factor: f, ageSecs: k * res } : null;
      const oracle = priceFor(mode, pool, records(Math.min(k, MAX_RECORDS), pushMultiple, f), stored);
      const liq = oracle === null ? 0 : underwater.filter((p) => healthFactor(p, oracle, pool.cFactor) < 1).length;
      const c = perCase.get(id)!;
      if (oracle === null) c.none++;
      else c.maxOracle = Math.max(c.maxOracle, oracle);
      c.minLiq = Math.min(c.minLiq, liq);
      c.maxLiq = Math.max(c.maxLiq, liq);
      if (underwater.length > 0 && liq === 0) {
        c.stopped++;
        c.first ??= k;
      }
      if (k % (3600 / res) === 0 || k === 1) {
        row[`${id}OracleUsd`] = oracle === null ? null : round4(oracle);
        row[`${id}Liquidatable`] = liq;
      }
    }
    if (Object.keys(row).length > 1) series.push(row);
  }
  const variants: VariantResult[] = cases.map(([id, label, mode]) => {
    const c = perCase.get(id)!;
    const stored: StoredGood | null = id === 'aegis-read' ? { factor: f, ageSecs: holdRecords * res } : null;
    const oracle = priceFor(mode, pool, records(Math.min(holdRecords, MAX_RECORDS), pushMultiple, f), stored);
    const r = liquidationRound({ positions: ctx.portfolio, oraclePriceUsd: oracle, marketPriceUsd: market, ladder: shiftLadder(ctx.ladder, f), cFactor: pool.cFactor, liquidatorMargin: ctx.liquidatorMargin });
    return variant(ctx, {
      id: `hold-${id}`,
      label,
      oracle: kindOf(mode),
      oraclePriceUsd: oracle,
      marketPriceUsd: market,
      liquidatablePositions: r.liquidatable,
      liquidatedPositions: r.liquidated,
      blockedPositions: r.blocked,
      unfilledPositions: r.unfilled,
      badDebtUsd: r.badDebtUsd,
      extra: {
        holdSecs: holdRecords * res,
        underwaterAtMarket: underwater.length,
        recordsWithoutPrice: c.none,
        minLiquidatableDuringHold: c.minLiq === Number.POSITIVE_INFINITY ? 0 : c.minLiq,
        maxLiquidatableDuringHold: c.maxLiq,
        liquidationsStoppedSecs: c.stopped * res,
        liquidationsStoppedAfterSecs: c.first === null ? null : (c.first - 1) * res,
        maxOracleUsd: c.maxOracle === 0 ? null : round4(c.maxOracle),
      },
    });
  });
  return scenario(
    'hold-above-band',
    `Price held ${pushMultiple}× above the band for ${hours} h`,
    `The market and an honest source have fallen ${marketDropPct}%, so ${underwater.length} borrowers are underwater. One of them holds the source at ${pushMultiple}× the reference, above the hard band, for ${hours} hours to escape liquidation.`,
    [
      'D15: above the hard band the adapter never returns None. It answers with the last good price: the newest record at or below the band in the confirmation window (D11), or the price the keeper last stored with poke (up to 24 h old, clamped to the cap); with neither, the cap.',
      'Poked before the push: the keeper stores the honest price with `poke` every record (D16: `lastprice` itself stores nothing), so this is normal operation. Nobody poked it: the window covers the first hour, then the cap, at which underwater borrowers can look healthy.',
      `One record every ${res} s; the series shows the first record and one per hour.`,
      'Holding the push costs one push per record; arbitrage reverting it is not modelled.',
    ],
    variants,
    series,
  );
}

// ---------------------------------------------------------------------------
// A real 25 % fall in one day (D14)
// ---------------------------------------------------------------------------

/**
 * The market falls `dropPct` over `hours` hours in even hourly steps and the
 * source follows with one record per resolution. Each hour liquidators act on
 * the oracle price and sell into a book that has refilled at the new price.
 * D14: the adapter returns every lower price at once, so it never loses the
 * price and liquidations run hour by hour, as with no adapter.
 */
export function crashDay(ctx: SimContext, dropPct: number, hours: number): ScenarioResult {
  const pool = ctx.pool;
  const res = pool.sourceResolutionSecs;
  const perHour = Math.max(1, Math.round(3600 / res));
  const variants: VariantResult[] = [];
  const series: Record<string, unknown>[] = [];
  const marketAt = (record: number) => 1 - (dropPct / 100) * Math.min(1, record / (hours * perHour));
  for (const [mode, name] of MODES) {
    let positions = ctx.portfolio;
    let liquidatable = 0;
    let liquidated = 0;
    let unfilled = 0;
    let bad = 0;
    let hoursWithoutPrice = 0;
    let maxGapPct = 0;
    let lastOracle: number | null = null;
    for (let h = 1; h <= hours; h++) {
      const newest = h * perHour;
      const factors = Array.from({ length: MAX_RECORDS }, (_, i) => marketAt(Math.max(0, newest - i)));
      const market = factors[0]!;
      const oracle = priceFor(mode, pool, factors);
      lastOracle = oracle;
      if (oracle === null) hoursWithoutPrice++;
      else maxGapPct = Math.max(maxGapPct, (Math.abs(oracle - pool.refPriceUsd * market) / (pool.refPriceUsd * market)) * 100);
      const r = liquidationRound({
        positions,
        oraclePriceUsd: oracle,
        marketPriceUsd: pool.refPriceUsd * market,
        ladder: shiftLadder(ctx.ladder, market),
        cFactor: pool.cFactor,
        liquidatorMargin: ctx.liquidatorMargin,
      });
      positions = r.remaining;
      liquidatable += r.liquidatable;
      liquidated += r.liquidated;
      unfilled += r.unfilled;
      bad += r.badDebtUsd;
      if (mode === 'aegis-window') series.push({ hour: h, marketPriceUsd: round4(pool.refPriceUsd * market), oraclePriceUsd: oracle === null ? null : round4(oracle), liquidatedThisHour: r.liquidated });
    }
    const end = 1 - dropPct / 100;
    variants.push(
      variant(ctx, {
        id: `crash${dropPct}-${mode}`,
        label: `−${dropPct}% over ${hours} h · ${name}`,
        oracle: kindOf(mode),
        oraclePriceUsd: lastOracle,
        marketPriceUsd: pool.refPriceUsd * end,
        liquidatablePositions: liquidatable,
        liquidatedPositions: liquidated,
        blockedPositions: 0,
        unfilledPositions: unfilled,
        badDebtUsd: bad,
        extra: {
          hoursWithoutPrice,
          maxOracleGapPct: round4(maxGapPct),
          underwaterLeftAtMarket: positions.filter((p) => healthFactor(p, pool.refPriceUsd * end, pool.cFactor) < 1).length,
          refPriceAfterUsd: mode === 'raw' ? null : round4(pool.refPriceUsd * end),
        },
      }),
    );
  }
  return scenario(
    'crash',
    `A real ${dropPct}% fall in one day`,
    `The token loses ${dropPct}% of its value over ${hours} hours and the market and source follow. Liquidations must keep running all the way down.`,
    [
      `Even hourly steps; the source has one record per resolution (${res} s). Liquidators act once an hour on the oracle price, and the book refills at the new price each hour.`,
      'D14: the adapter returns every lower price at once and unchanged, with or without the confirmation window, and emits price_below_band for the monitor below the lower band.',
      `The ref updater can then lower ref_price to the new value in one call (no step or interval limit downward); a later recovery moves it up at most max_ref_step_bps ${pool.adapter.maxRefStepBps} per step.`,
    ],
    variants,
    series,
  );
}
