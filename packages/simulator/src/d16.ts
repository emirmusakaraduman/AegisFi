/**
 * Scenarios from the panel review (D16): the weaknesses the review found,
 * each shown before and after the fix, so the report states the limits next
 * to the strengths.
 *
 * - hold-in-band: the source held just under the hard band. The adapter
 *   answers the cap (D1's upper clamp); borrowers whose fair value fell more
 *   than the c_factor margin look healthy for as long as the hold lasts.
 *   D16 makes it visible (`price_capped`), it does not stop it.
 * - dip-then-pin: one record pushed down, poked into storage, then the
 *   source held above the hard band. Before D16 the dip stood in for up to
 *   24 h; since D16 for at most the confirmation window.
 * - ref-cut-rwa / ref-cut-usdc: a stolen ref-updater key. Before D16 one
 *   call priced every RWA borrower at ~0, or valued all USDC debt at ~0.
 */
import { adapterPrice, capPrice, refMove, type AssetConfig } from './adapter.ts';
import { NOW, fromOracleUnits, healthFactor, liquidationRound, oracleWithHistory, shiftLadder, sourceUnits } from './model.ts';
import { round2, round4, scenario, variant, type ScenarioResult, type SimContext, type VariantResult } from './scenarios.ts';

const MAX_RECORDS = 12;

/** Fair-value debt shortfall of positions that are insolvent at the market but not liquidatable at the oracle. */
function hidden(ctx: SimContext, oracle: number | null, market: number) {
  let underwater = 0;
  let insolvent = 0;
  let latentBadDebtUsd = 0;
  for (const p of ctx.portfolio) {
    const atMarket = healthFactor(p, market, ctx.pool.cFactor) < 1;
    const liquidatable = oracle !== null && healthFactor(p, oracle, ctx.pool.cFactor) < 1;
    if (!atMarket || liquidatable) continue;
    underwater++;
    const shortfall = p.debtUsd - p.collateralTokens * market;
    if (shortfall > 0) {
      insolvent++;
      latentBadDebtUsd += shortfall;
    }
  }
  return { underwater, insolvent, latentBadDebtUsd };
}

/** The source held at the hard band edge while the market falls `dropsPct`. */
export function holdInBand(ctx: SimContext, dropsPct: number[]): ScenarioResult {
  const pool = ctx.pool;
  const edge = 1 + pool.adapter.hardBandBps / 10_000;
  const capUsd = fromOracleUnits(capPrice(pool.adapter)!, pool.oracleDecimals);
  const variants: VariantResult[] = [];
  for (const d of dropsPct) {
    const f = 1 - d / 100;
    const market = pool.refPriceUsd * f;
    for (const kind of ['aegis', 'raw'] as const) {
      const oracle = oracleWithHistory(kind, pool, Array(MAX_RECORDS).fill(edge), 0, pool.adapter, null);
      const r = liquidationRound({ positions: ctx.portfolio, oraclePriceUsd: oracle, marketPriceUsd: market, ladder: shiftLadder(ctx.ladder, f), cFactor: pool.cFactor, liquidatorMargin: ctx.liquidatorMargin });
      const h = hidden(ctx, oracle, market);
      variants.push(
        variant(ctx, {
          id: `in-band-${kind}-${d}`,
          label: `${kind === 'aegis' ? 'AegisFi adapter' : 'No adapter'} · market −${d}%`,
          oracle: kind,
          oraclePriceUsd: oracle,
          marketPriceUsd: market,
          liquidatablePositions: r.liquidatable,
          liquidatedPositions: r.liquidated,
          blockedPositions: h.underwater,
          unfilledPositions: r.unfilled,
          badDebtUsd: r.badDebtUsd,
          extra: {
            hiddenUnderwater: h.underwater,
            hiddenInsolvent: h.insolvent,
            latentBadDebtUsd: round2(h.latentBadDebtUsd),
            event: kind === 'aegis' ? 'price_capped' : null,
          },
        }),
      );
    }
  }
  const breakEven = round4(1 - (capUsd / pool.refPriceUsd) * pool.cFactor);
  return scenario(
    'hold-in-band',
    'Source held just under the hard band',
    `An underwater borrower holds the source at ${round4(edge)}× the reference, just inside the hard band, while the market falls. The adapter answers the cap (${round4(capUsd)} USD) for as long as the hold lasts; borrowing stays bounded by B_max.`,
    [
      'This is the cost of the upper clamp (D1): any price at or above the cap is answered with the cap, and a hold inside the band never triggers the fallback.',
      `A borrower is insolvent at the market only once it falls more than about ${round2(breakEven * 100)}% below the reference (1 − cap × c_factor); until then the hold delays liquidations without creating bad debt.`,
      'Since D16 every capped read publishes `price_capped`, and the monitor raises PRICE_CLAMPED to an alert after 15 minutes; the response is a ref cut (allowed down to the fresh source price) or the guardian putting the pool on ice.',
      '"latentBadDebtUsd" is the shortfall at the market of the positions the hold hides, if the hold lasted until they were closed.',
    ],
    variants,
  );
}

/** One record pushed `dipPct` down and poked, then the source held at `pushMultiple` for `hours`. */
export function dipThenPin(ctx: SimContext, dipPct: number, pushMultiple: number, hours: number): ScenarioResult {
  const pool = ctx.pool;
  const res = pool.sourceResolutionSecs;
  const dip = 1 - dipPct / 100;
  const holdRecords = Math.max(1, Math.round((hours * 3600) / res));
  const market = pool.refPriceUsd;
  const before: AssetConfig = { ...pool.adapter, windowSecs: 86_399n };
  const cases: [string, string, AssetConfig][] = [
    ['d16', 'AegisFi adapter (D16)', pool.adapter],
    ['before', 'AegisFi adapter before D16 (dip pinned up to 24 h)', before],
  ];
  const series: Record<string, unknown>[] = [];
  const stats = new Map<string, { atDip: number; maxWrong: number }>();
  for (const [id] of cases) stats.set(id, { atDip: 0, maxWrong: 0 });
  for (let k = 1; k <= holdRecords; k++) {
    // Newest first: k pushes, then the dip, then honest records.
    const factors = Array.from({ length: MAX_RECORDS }, (_, i) => (i < k ? pushMultiple : i === k ? dip : 1));
    const row: Record<string, unknown> = { secondsIntoHold: k * res };
    for (const [id, , config] of cases) {
      const oracle = oracleWithHistory('aegis', pool, factors, 0, config, { factor: dip, ageSecs: k * res });
      const wrong = oracle === null ? 0 : ctx.portfolio.filter((p) => healthFactor(p, oracle, pool.cFactor) < 1 && healthFactor(p, market, pool.cFactor) >= 1).length;
      const st = stats.get(id)!;
      if (oracle !== null && oracle < market * (1 - pool.adapter.lowBandBps / 10_000) - 1e-9) st.atDip++;
      st.maxWrong = Math.max(st.maxWrong, wrong);
      if (k % (3600 / res) === 0 || k === 1) {
        row[`${id}OracleUsd`] = oracle === null ? null : round4(oracle);
        row[`${id}WronglyLiquidatable`] = wrong;
      }
    }
    if (Object.keys(row).length > 1) series.push(row);
  }
  const variants = cases.map(([id, label]) => {
    const st = stats.get(id)!;
    return variant(ctx, {
      id: `pin-${id}`,
      label,
      oracle: 'aegis',
      oraclePriceUsd: null,
      marketPriceUsd: market,
      liquidatablePositions: st.maxWrong,
      liquidatedPositions: 0,
      blockedPositions: 0,
      unfilledPositions: 0,
      badDebtUsd: 0,
      extra: { secondsAtDipPrice: st.atDip * res, maxWronglyLiquidatable: st.maxWrong, holdSecs: holdRecords * res },
    });
  });
  return scenario(
    'dip-then-pin',
    `One ${dipPct}% dip pinned by a ${pushMultiple}× hold`,
    `The market stays at the reference. An attacker pushes one record ${dipPct}% down (it passes at once, D14), pokes it into storage, then holds the source ${pushMultiple}× above the hard band for ${hours} h so the adapter keeps answering the stored dip.`,
    [
      `D16: a stored or window record below the lower band stands in only while it is at most window_secs (${Number(pool.adapter.windowSecs)} s) old; after that the answer is raised to the lower band edge.`,
      '"maxWronglyLiquidatable": positions liquidatable at the oracle price but healthy at the market. The dip itself (one record) passes in every variant; D12 measures its cost.',
      '"before" replays the pre-D16 rule: the stored dip stood in for up to 24 h.',
    ],
    variants,
    series,
  );
}

/** A stolen ref-updater key cuts the RWA ref to 1 stroop. */
export function refCutRwa(ctx: SimContext): ScenarioResult {
  const pool = ctx.pool;
  const market = pool.refPriceUsd;
  const source = sourceUnits(pool.adapter.refPrice, 1);
  const move = refMove(pool.adapter, 1n, source);
  const cut: AssetConfig = { ...pool.adapter, refPrice: 1n };
  const history = Array.from({ length: MAX_RECORDS - 1 }, (_, i) => ({ price: source, timestamp: NOW - BigInt((i + 1) * pool.sourceResolutionSecs) }));
  const before = adapterPrice(cut, source, 0n, NOW, history, { price: source, timestamp: NOW - 300n });
  const beforeUsd = before === null ? null : fromOracleUnits(before, pool.oracleDecimals);
  const after = oracleWithHistory('aegis', pool, Array(MAX_RECORDS).fill(1), 0);
  const variants = (
    [
      ['d16', `AegisFi adapter (D16): the cut is refused (${move})`, after],
      ['before', 'AegisFi adapter before D16: the cut applies', beforeUsd],
    ] as [string, string, number | null][]
  ).map(([id, label, oracle]) => {
    const r = liquidationRound({ positions: ctx.portfolio, oraclePriceUsd: oracle, marketPriceUsd: market, ladder: shiftLadder(ctx.ladder, 1), cFactor: pool.cFactor, liquidatorMargin: ctx.liquidatorMargin });
    const wrong = oracle === null ? 0 : ctx.portfolio.filter((p) => healthFactor(p, oracle, pool.cFactor) < 1 && healthFactor(p, market, pool.cFactor) >= 1).length;
    return variant(ctx, {
      id: `ref-cut-rwa-${id}`,
      label,
      oracle: 'aegis',
      oraclePriceUsd: oracle,
      marketPriceUsd: market,
      liquidatablePositions: r.liquidatable,
      liquidatedPositions: r.liquidated,
      blockedPositions: r.blocked,
      unfilledPositions: r.unfilled,
      badDebtUsd: r.badDebtUsd,
      extra: { wronglyLiquidatable: wrong, refMove: id === 'd16' ? move : 'ok' },
    });
  });
  return scenario(
    'ref-cut-rwa',
    'Stolen ref-updater key cuts the RWA reference to ~0',
    'The market and the source stay at the reference. The ref updater calls set_ref_price(RWA, 1 stroop).',
    [
      'Before D16 a fall had no limit (D14): the honest source sat far above the new band, the stored price was filtered against the new band, and the adapter answered the new cap, about 0. Every borrower was liquidatable and recovery needed the 7-day queue.',
      'D16: with a fresh source price a fall may not take the new cap below it (RefBelowSource); with no fresh price, a fall is one step per interval. The admin or the guardian can also revoke the ref updater at once.',
    ],
    variants,
  );
}

/** A stolen ref-updater key cuts the Fixed USDC reference to 1 stroop. */
export function refCutUsdc(ctx: SimContext): ScenarioResult {
  const pool = ctx.pool;
  const usdc: AssetConfig = { mode: 'Fixed', refPrice: 10n ** BigInt(pool.oracleDecimals), capBps: 0, hardBandBps: 0, lowBandBps: 0, windowSecs: 0n, maxAgeSecs: 0n, maxRefStepBps: pool.adapter.maxRefStepBps, minRefIntervalSecs: pool.adapter.minRefIntervalSecs };
  const move = refMove(usdc, 1n, null);
  const capUsd = fromOracleUnits(capPrice(pool.adapter)!, pool.oracleDecimals);
  const bMax = pool.supplyCapTokens * capUsd * pool.cFactor;
  const drain = pool.poolSizeUsd * pool.maxUtil;
  const variants = (
    [
      ['d16', `AegisFi adapter (D16): refused (${move})`, Math.min(bMax, drain)],
      ['before', 'AegisFi adapter before D16: USDC priced at 1e-14', drain],
    ] as [string, string, number][]
  ).map(([id, label, borrow]) =>
    variant(ctx, {
      id: `ref-cut-usdc-${id}`,
      label,
      oracle: 'aegis',
      oraclePriceUsd: pool.refPriceUsd,
      marketPriceUsd: pool.refPriceUsd,
      liquidatablePositions: 0,
      liquidatedPositions: 0,
      blockedPositions: 0,
      unfilledPositions: 0,
      badDebtUsd: id === 'before' ? round2(drain) : 0,
      extra: { attackerBorrowUsd: round2(borrow), bMaxUsd: round2(bMax), refMove: id === 'd16' ? move : 'ok' },
    }),
  );
  return scenario(
    'ref-cut-usdc',
    'Stolen ref-updater key cuts the USDC reference to ~0',
    'USDC is the Fixed debt asset (D2). The ref updater calls set_ref_price(USDC, 1 stroop).',
    [
      'Before D16 the call applied at once: all USDC debt was valued at about 0, so dust collateral could borrow every USDC the pool lends (pool size × max_util), in the same ledger; the guardian could only react after.',
      'D16: a Fixed asset\'s ref changes only through the 7-day queue (FixedRefLocked). B_max = supply_cap × cap × c_factor holds again for a stolen ref-updater key.',
      '"badDebtUsd" of the before variant is the drained USDC (the attacker never repays).',
    ],
    variants,
  );
}

