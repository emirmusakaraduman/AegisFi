/**
 * Scenario for D19 (standby from the last good price and the NAV).
 *
 * source-outage: the source stops updating for `hours` while the market falls
 * `marketDropPct` %; the keeper stored the last fresh record (at the
 * reference) just before. The NAV feed (12 h cadence) is honest, marked down
 * a little, or wrong by far more than `disagree`.
 *
 * - D17 (standby off): after max_age_secs the adapter answers None and Blend
 *   reverts every call that prices the asset: no liquidation, no borrowing, no
 *   collateral withdrawal (D3).
 * - D19: for at most `fallback_secs` the adapter answers
 *   `max(min(nav, stored), navLine)`, so withdrawals, repay checks and
 *   liquidations of positions already under water at that price keep
 *   working. It cannot see the fall either: borrowing against the stored
 *   price stays open, which is why the runbook stops new borrowing at once
 *   (pool guard). A NAV that disagrees by more than `disagree` gives None,
 *   exactly D17.
 */
import { blendLoadPrice, lastprice, type AssetConfig, type PriceData } from './adapter.ts';
import { NOW, fromOracleUnits, liquidationRound, shiftLadder, sourceUnits, type PoolParams } from './model.ts';
import { withNavCheck, type NavConfirm } from './d17.ts';
import { round4, scenario, variant, type ScenarioResult, type SimContext } from './scenarios.ts';

export interface SourceOutage {
  hours: number;
  marketDropPct: number;
  fallbackSecs: number;
}

/** The D17 config of the pool with the D19 standby on. */
export function withStandby(pool: PoolParams, nc: NavConfirm, fallbackSecs: number): AssetConfig {
  const c = withNavCheck(pool, nc);
  return { ...c, navCheck: { ...c.navCheck!, fallbackSecs: BigInt(fallbackSecs) } };
}

/** The price Blend loads at `secs` into the outage, or null (revert). */
export function outagePrice(pool: PoolParams, config: AssetConfig, secs: number, navFactor: number | null): number | null {
  const now = NOW;
  const t = BigInt(secs);
  const last: PriceData = { price: sourceUnits(pool.adapter.refPrice, 1), timestamp: now - t };
  // The keeper poked the last fresh record (at the ref, below the cap).
  const stored: PriceData = { price: pool.adapter.refPrice, timestamp: now - t };
  const nav: PriceData | null = navFactor === null ? null : { price: sourceUnits(pool.adapter.refPrice, navFactor), timestamp: now - 3_600n };
  const p = blendLoadPrice(lastprice(config, last, now, null, stored, nav), now);
  return p === null ? null : fromOracleUnits(p, pool.oracleDecimals);
}

export function sourceOutage(ctx: SimContext, nc: NavConfirm, o: SourceOutage): ScenarioResult {
  const pool = ctx.pool;
  const d17 = withNavCheck(pool, nc);
  const d19 = withStandby(pool, nc, o.fallbackSecs);
  const factorAt = (h: number) => 1 - (o.marketDropPct / 100) * (h / o.hours);
  const disagree = nc.disagreeBps / 10_000;

  type Run = { liquidated: number; liquidatable: number; blocked: number; unfilled: number; badDebt: number; answeredSecs: number; perHour: (number | null)[] };
  const run = (config: AssetConfig, navFactor: number | null): Run => {
    let positions = ctx.portfolio;
    const r: Run = { liquidated: 0, liquidatable: 0, blocked: 0, unfilled: 0, badDebt: 0, answeredSecs: 0, perHour: [] };
    for (let h = 0; h < o.hours; h++) {
      const oracle = outagePrice(pool, config, h * 3_600, navFactor);
      if (oracle !== null && h > 0) r.answeredSecs += 3_600;
      const f = factorAt(h);
      const round = liquidationRound({ positions, oraclePriceUsd: oracle, marketPriceUsd: pool.refPriceUsd * f, ladder: shiftLadder(ctx.ladder, f), cFactor: pool.cFactor, liquidatorMargin: ctx.liquidatorMargin });
      positions = round.remaining;
      r.liquidated += round.liquidated;
      r.liquidatable += round.liquidatable;
      r.unfilled += round.unfilled;
      r.badDebt += round.badDebtUsd;
      r.blocked = Math.max(r.blocked, round.blocked);
      r.perHour.push(oracle);
    }
    return r;
  };
  const honest = run(d19, 1);
  const marked = run(d19, 1 - disagree / 2);
  const wrong = run(d19, 1 - 3 * disagree);
  const off = run(d17, 1);
  const final = pool.refPriceUsd * factorAt(o.hours - 1);
  // What a new borrower can take out per token above its market value while
  // the standby answers the stored price (the reason the runbook pauses borrowing).
  // (Blend reverts a borrow when the adapter answers None, so no edge then.)
  const edge = (r: Run) => {
    const last = r.perHour[r.perHour.length - 1] ?? null;
    return last === null ? 0 : Math.max(0, last * pool.cFactor - final * pool.cFactor);
  };
  const mk = (id: string, label: string, r: Run, extra: Record<string, number | string | null>) =>
    variant(ctx, {
      id,
      label,
      oracle: 'aegis',
      oraclePriceUsd: r.perHour[r.perHour.length - 1] ?? null,
      marketPriceUsd: round4(final),
      liquidatablePositions: r.liquidatable,
      liquidatedPositions: r.liquidated,
      blockedPositions: r.blocked,
      unfilledPositions: r.unfilled,
      badDebtUsd: r.badDebt,
      extra: { secondsAnswered: r.answeredSecs, staleBorrowEdgeUsdPerToken: round4(edge(r)), ...extra },
    });
  const series = Array.from({ length: o.hours }, (_, h) => ({
    hour: h,
    marketPriceUsd: round4(pool.refPriceUsd * factorAt(h)),
    d17OraclePriceUsd: off.perHour[h],
    d19OraclePriceUsd: honest.perHour[h],
    d19MarkedDownOraclePriceUsd: marked.perHour[h],
    d19WrongNavOraclePriceUsd: wrong.perHour[h],
  }));
  return scenario(
    'source-outage',
    `Source silent for ${o.hours} hours, standby on (D19)`,
    `The source stops at t = 0 (the keeper stored its last record, at the reference) while the market falls ${o.marketDropPct}% over ${o.hours} h. D17 answers None after max_age_secs; D19 answers from the stored price and the NAV for at most ${o.fallbackSecs} s.`,
    [
      `D19 answer: max(min(NAV, stored), min(NAV, ref) × (1 − ${nc.disagreeBps / 100}%)), with the stored record's timestamp, for at most fallback_secs (${o.fallbackSecs} s) after it; never above the stored price, so never above the cap.`,
      `A NAV more than ${nc.disagreeBps / 100}% below min(stored, ref) gives None, as without D19: the NAV never sets the price alone.`,
      'The standby cannot see a fall that happens during the outage. It keeps withdrawals and liquidations of positions under water at the stored price running; new borrowing at the stored price stays open, so the runbook (GOVERNANCE.md §3.6) stops borrowing through the pool guard.',
      'NAV records are 1 h old here (12 h cadence, within nav_max_age_secs).',
    ],
    [
      mk('d17', 'Standby off (D17): None after max_age', off, {}),
      mk('d19-honest', 'D19 · NAV at the reference', honest, {}),
      mk('d19-marked-down', `D19 · NAV marked down ${((disagree / 2) * 100).toFixed(1)}%`, marked, {}),
      mk('d19-wrong-nav', `D19 · NAV ${(3 * disagree * 100).toFixed(0)}% low (disagrees)`, wrong, {}),
    ],
    series,
  );
}
