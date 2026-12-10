/**
 * The brief's five stress scenarios and the YieldBlox replay (CLAUDE.md
 * "Stres testi"). Each returns chart-ready rows: liquidated positions, bad
 * debt and the backstop's coverage, per variant (with the AegisFi adapter /
 * reading the source directly).
 */
import type { UsdLevel } from '@aegisfi/risk-engine';
import { BPS, adapterPrice, capPrice, rawPrice, scaledLimit, validateConfig, type AssetConfig } from './adapter.ts';
import {
  NOW,
  backstopCoverage,
  fromOracleUnits,
  healthFactor,
  liquidationRound,
  oraclePriceUsd,
  oraclePriceUsdAt,
  sellAndConsume,
  shiftLadder,
  sourceUnits,
  totalDebt,
  type OracleKind,
  type PoolParams,
  type Position,
} from './model.ts';

export interface SimContext {
  pool: PoolParams;
  portfolio: Position[];
  /** Liquidation ladder at today's market (USD levels, best first). */
  ladder: UsdLevel[];
  liquidatorMargin: number;
  backstopUsd: number;
  /** Cheapest cost (USD, net of tokens bought) to push the source to `multiple × ref`. */
  pushCostUsd: (multiple: number) => number | null;
  /** Cheapest cost (USD, net shortfall of tokens sold) to push the source down to `multiple × ref`. */
  pushDownCostUsd: (multiple: number) => number | null;
}

/** One bar of a scenario chart. */
export interface VariantResult {
  id: string;
  label: string;
  oracle: OracleKind;
  /** RWA price the pool reads, USD; null = Blend reverts (adapter None). */
  oraclePriceUsd: number | null;
  marketPriceUsd: number;
  liquidatablePositions: number;
  liquidatedPositions: number;
  /** Positions under water at the market price that cannot be liquidated because the oracle reverts. */
  blockedPositions: number;
  unfilledPositions: number;
  badDebtUsd: number;
  backstopUsd: number;
  /** 0..1; 1 when there is no bad debt. */
  backstopCoverage: number;
  uncoveredBadDebtUsd: number;
  /** Scenario-specific numbers (attacker borrow, profit, ...). */
  extra?: Record<string, number | string | null>;
}

export interface ScenarioResult {
  id: string;
  title: string;
  description: string;
  assumptions: string[];
  variants: VariantResult[];
  /** Columns ready for a bar chart: one entry per variant, in order. */
  chart: {
    x: string[];
    liquidatedPositions: number[];
    badDebtUsd: number[];
    backstopCoverage: number[];
  };
  /** Optional time series (stale oracle). */
  series?: Record<string, unknown>[];
}

export function scenario(id: string, title: string, description: string, assumptions: string[], variants: VariantResult[], series?: Record<string, unknown>[]): ScenarioResult {
  return {
    id,
    title,
    description,
    assumptions,
    variants,
    chart: {
      x: variants.map((v) => v.label),
      liquidatedPositions: variants.map((v) => v.liquidatedPositions),
      badDebtUsd: variants.map((v) => round2(v.badDebtUsd)),
      backstopCoverage: variants.map((v) => round4(v.backstopCoverage)),
    },
    ...(series ? { series } : {}),
  };
}

export const round2 = (x: number) => Math.round(x * 100) / 100;
export const round4 = (x: number) => Math.round(x * 10_000) / 10_000;

export function variant(ctx: SimContext, base: Omit<VariantResult, 'backstopUsd' | 'backstopCoverage' | 'uncoveredBadDebtUsd'>): VariantResult {
  const cov = backstopCoverage(base.badDebtUsd, ctx.backstopUsd);
  return { ...base, badDebtUsd: round2(base.badDebtUsd), backstopUsd: round2(cov.backstopUsd), backstopCoverage: round4(cov.coverage), uncoveredBadDebtUsd: round2(cov.uncoveredUsd) };
}

const KINDS: [OracleKind, string][] = [
  ['aegis', 'AegisFi adapter'],
  ['raw', 'No adapter (source read directly)'],
];

/** A gap move of the market (and an honest, fresh source) by `factor`, liquidations in one round. */
function gapMove(ctx: SimContext, kind: OracleKind, factor: number, depthFactor = 1) {
  const ladder = shiftLadder(ctx.ladder, factor, depthFactor);
  const market = ctx.pool.refPriceUsd * factor;
  const oracle = oraclePriceUsd(kind, ctx.pool, factor, 0);
  const r = liquidationRound({ positions: ctx.portfolio, oraclePriceUsd: oracle, marketPriceUsd: market, ladder, cFactor: ctx.pool.cFactor, liquidatorMargin: ctx.liquidatorMargin });
  return { r, oracle, market };
}

// ---------------------------------------------------------------------------
// 1. Price drops
// ---------------------------------------------------------------------------

export function priceDrops(ctx: SimContext, dropsPct: number[]): ScenarioResult {
  const variants: VariantResult[] = [];
  for (const d of dropsPct) {
    for (const [kind, name] of KINDS) {
      const { r, oracle, market } = gapMove(ctx, kind, 1 - d / 100);
      variants.push(
        variant(ctx, {
          id: `drop${d}-${kind}`,
          label: `−${d}% · ${name}`,
          oracle: kind,
          oraclePriceUsd: oracle,
          marketPriceUsd: market,
          liquidatablePositions: r.liquidatable,
          liquidatedPositions: r.liquidated,
          blockedPositions: r.blocked,
          unfilledPositions: r.unfilled,
          badDebtUsd: r.badDebtUsd,
          extra: { proceedsUsd: round2(r.proceedsUsd), repaidUsd: round2(r.repaidUsd) },
        }),
      );
    }
  }
  return scenario(
    'price-drop',
    'Price drops 5%, 15% and 30%',
    'The market and an honest source fall in one gap move; every position with HF < 1 is liquidated in the same round into the measured order book and AMMs.',
    [
      'Gap move: no liquidations on the way down (worst case for bad debt).',
      'A drop passes the adapter at once and unchanged (D14), so both oracles give the same price. The confirmation window covers only prices above the hard band (breaker-attack and hold-above-band scenarios).',
      'Liquidators sell all seized collateral into one shared ladder, worst positions first.',
    ],
    variants,
  );
}

// ---------------------------------------------------------------------------
// 2. Stale oracle
// ---------------------------------------------------------------------------

export function staleOracle(ctx: SimContext, hours: number, marketDropPct: number): ScenarioResult {
  const finalFactor = 1 - marketDropPct / 100;
  const factorAt = (h: number) => 1 - (marketDropPct / 100) * (h / hours);

  type Run = { positions: Position[]; liquidated: number; liquidatable: number; blocked: number; unfilled: number; badDebt: number; perHour: { liquidated: number; blocked: number; oracle: number | null }[] };
  const run = (mode: 'fresh' | 'aegis-stale' | 'raw-stale'): Run => {
    const s: Run = { positions: ctx.portfolio, liquidated: 0, liquidatable: 0, blocked: 0, unfilled: 0, badDebt: 0, perHour: [] };
    for (let h = 0; h <= hours; h++) {
      const f = factorAt(h);
      const resumed = h === hours;
      // Source: fresh at the market price, or stuck at the last update (t = 0, ref) until it resumes.
      let oracle: number | null;
      if (mode === 'fresh' || resumed) oracle = oraclePriceUsd(mode === 'raw-stale' ? 'raw' : 'aegis', ctx.pool, f, 0);
      else oracle = oraclePriceUsd(mode === 'aegis-stale' ? 'aegis' : 'raw', ctx.pool, 1, h * 3600);
      // The market's depth recovers each hour.
      const ladder = shiftLadder(ctx.ladder, f);
      const r = liquidationRound({ positions: s.positions, oraclePriceUsd: oracle, marketPriceUsd: ctx.pool.refPriceUsd * f, ladder, cFactor: ctx.pool.cFactor, liquidatorMargin: ctx.liquidatorMargin });
      s.positions = r.remaining;
      s.liquidated += r.liquidated;
      s.liquidatable += r.liquidatable;
      s.unfilled += r.unfilled;
      s.badDebt += r.badDebtUsd;
      s.blocked = Math.max(s.blocked, r.blocked);
      s.perHour.push({ liquidated: s.liquidated, blocked: r.blocked, oracle });
    }
    return s;
  };
  const runs = { fresh: run('fresh'), aegis: run('aegis-stale'), raw: run('raw-stale') };

  // Borrowing stays open against a stale price without the adapter: what a new
  // borrower could take out per collateral token above its market value.
  const staleBorrowEdge = Math.max(0, ctx.pool.refPriceUsd * ctx.pool.cFactor - ctx.pool.refPriceUsd * finalFactor);
  const mk = (id: string, label: string, kind: OracleKind, r: Run, extra: Record<string, number | string | null>) =>
    variant(ctx, {
      id,
      label,
      oracle: kind,
      oraclePriceUsd: r.perHour[r.perHour.length - 1]!.oracle,
      marketPriceUsd: ctx.pool.refPriceUsd * finalFactor,
      liquidatablePositions: r.liquidatable,
      liquidatedPositions: r.liquidated,
      blockedPositions: r.blocked,
      unfilledPositions: r.unfilled,
      badDebtUsd: r.badDebt,
      extra,
    });

  const series = Array.from({ length: hours + 1 }, (_, h) => ({
    hour: h,
    marketPriceUsd: round4(ctx.pool.refPriceUsd * factorAt(h)),
    freshOraclePriceUsd: runs.fresh.perHour[h]!.oracle,
    aegisStaleOraclePriceUsd: runs.aegis.perHour[h]!.oracle,
    rawStaleOraclePriceUsd: runs.raw.perHour[h]!.oracle,
    liquidatedFresh: runs.fresh.perHour[h]!.liquidated,
    liquidatedAegisStale: runs.aegis.perHour[h]!.liquidated,
    liquidatedRawStale: runs.raw.perHour[h]!.liquidated,
    blockedAegisStale: runs.aegis.perHour[h]!.blocked,
  }));

  return scenario(
    'stale-oracle',
    `Oracle not updated for ${hours} hours`,
    `The source's last update is at t = 0 while the market falls ${marketDropPct}% over ${hours} h; the feed resumes at t = ${hours} h. Compared with a source that keeps updating.`,
    [
      `Adapter: older than max_age_secs (${ctx.pool.adapter.maxAgeSecs} s) → None → Blend reverts: no liquidation, borrow or collateral withdrawal; supply and repay still work.`,
      'Without the adapter Blend accepts the stale price (< 24 h old): positions look healthy, nothing is liquidated, and borrowing stays open at the stale price.',
      'Market depth recovers every hour; when the feed resumes all overdue liquidations hit one ladder.',
    ],
    [
      mk('fresh', 'Source keeps updating (baseline)', 'aegis', runs.fresh, {}),
      mk('aegis-stale', 'Stale · AegisFi adapter', 'aegis', runs.aegis, { secondsWithoutPrice: Math.max(0, hours * 3600 - Number(ctx.pool.adapter.maxAgeSecs)) }),
      mk('raw-stale', 'Stale · No adapter', 'raw', runs.raw, { staleBorrowEdgeUsdPerToken: round4(staleBorrowEdge) }),
    ],
    series,
  );
}

// ---------------------------------------------------------------------------
// 3. Price pumped in one transaction
// ---------------------------------------------------------------------------

/**
 * An attacker holds the collateral room left under the supply cap, pushes the
 * source to `multiple × ref`, supplies, borrows the maximum, and walks away
 * when the price returns. Their position is then liquidated at the market.
 */
function pumpAttack(ctx: SimContext, kind: OracleKind, factor: number, sourceUnitsOverride?: bigint) {
  const pool = ctx.pool;
  const existing = ctx.portfolio.reduce((s, p) => s + p.collateralTokens, 0);
  const tokens = Math.max(0, pool.supplyCapTokens - existing);
  const available = Math.max(0, pool.poolSizeUsd * pool.maxUtil - totalDebt(ctx.portfolio));
  const oracle = sourceUnitsOverride === undefined ? oraclePriceUsd(kind, pool, factor, 0) : oraclePriceUsdAt(kind, pool, sourceUnitsOverride, 0);
  const borrow = oracle === null ? 0 : Math.min(tokens * oracle * pool.cFactor, available);
  // Back at the reference price: liquidate the attacker if HF < 1.
  const attacker: Position = { id: 0, collateralTokens: tokens, debtUsd: borrow, initialHealthFactor: Number.POSITIVE_INFINITY };
  const after = liquidationRound({
    positions: borrow > 0 ? [attacker] : [],
    oraclePriceUsd: oraclePriceUsd(kind, pool, 1, 0),
    marketPriceUsd: pool.refPriceUsd,
    ladder: shiftLadder(ctx.ladder, 1),
    cFactor: pool.cFactor,
    liquidatorMargin: ctx.liquidatorMargin,
  });
  const push = ctx.pushCostUsd(factor);
  // The attacker either repays (gain 0) or abandons collateral worth tokens × ref.
  const profit = Math.max(0, borrow - tokens * pool.refPriceUsd) - (push ?? 0);
  return { oracle, tokens, available, borrow, after, push, profit };
}

export function pump(ctx: SimContext, multiples: number[]): ScenarioResult {
  const variants: VariantResult[] = [];
  const bandFactor = 1 + ctx.pool.adapter.hardBandBps / 10_000;
  // The highest source price the adapter still accepts, exactly: floor(ref × (1 + band)).
  const bandEdge = scaledLimit(ctx.pool.adapter.refPrice, ctx.pool.adapter.hardBandBps)! / BPS;
  const cases: [string, number, OracleKind, string, bigint?][] = [];
  for (const m of multiples) {
    cases.push([`pump${m}-aegis`, m, 'aegis', `${m}× · AegisFi adapter`]);
    cases.push([`pump${m}-raw`, m, 'raw', `${m}× · No adapter`]);
  }
  cases.push(['pump-band-edge-aegis', bandFactor, 'aegis', `Pushed to the hard band edge (${round4(bandFactor)}×) · AegisFi adapter`, bandEdge]);
  for (const [id, factor, kind, label, units] of cases) {
    const a = pumpAttack(ctx, kind, factor, units);
    variants.push(
      variant(ctx, {
        id,
        label,
        oracle: kind,
        oraclePriceUsd: a.oracle,
        marketPriceUsd: ctx.pool.refPriceUsd,
        liquidatablePositions: a.after.liquidatable,
        liquidatedPositions: a.after.liquidated,
        blockedPositions: 0,
        unfilledPositions: a.after.unfilled,
        badDebtUsd: a.after.badDebtUsd,
        extra: {
          attackerCollateralTokens: round2(a.tokens),
          poolLiquidityUsd: round2(a.available),
          attackerBorrowUsd: round2(a.borrow),
          pushCostUsd: a.push === null ? null : round2(a.push),
          attackerProfitUsd: round2(a.profit),
        },
      }),
    );
  }
  return scenario(
    'pump',
    `Price pushed ${multiples.map((m) => `${m}×`).join(' and ')} in one transaction`,
    'An attacker fills the room left under the supply cap with collateral, pushes the source price, borrows the maximum USDC and abandons the position once the price returns; the position is then liquidated at the market.',
    [
      'The supply cap limits the attacker to supply_cap − the portfolio\'s collateral.',
      'Borrowing is limited by max_util of the USDC reserve: pool size × max_util − existing debt.',
      'Push cost: cheapest single venue from the risk engine\'s order-book and AMM model, net of the tokens bought.',
      'Above the hard band the adapter never returns None (D15): it answers with the last good price or, with none stored (the worst case modelled here), the cap. Either way the attacker borrows at most room × cap price × c_factor, as at the band edge.',
    ],
    variants,
  );
}

// ---------------------------------------------------------------------------
// 4. Liquidity falls 80%
// ---------------------------------------------------------------------------

export function liquidityCut(ctx: SimContext, cutPct: number, marketDropsPct: number[]): ScenarioResult {
  const variants: VariantResult[] = [];
  for (const d of marketDropsPct) {
    for (const [id, depth, label] of [
      [`drop${d}-full`, 1, `−${d}%, full liquidity`],
      [`drop${d}-cut`, 1 - cutPct / 100, `−${d}%, liquidity −${cutPct}%`],
    ] as const) {
      for (const [kind, name] of KINDS) {
        const { r, oracle, market } = gapMove(ctx, kind, 1 - d / 100, depth);
        variants.push(
          variant(ctx, {
            id: `${id}-${kind}`,
            label: `${label} · ${name}`,
            oracle: kind,
            oraclePriceUsd: oracle,
            marketPriceUsd: market,
            liquidatablePositions: r.liquidatable,
            liquidatedPositions: r.liquidated,
            blockedPositions: r.blocked,
            unfilledPositions: r.unfilled,
            badDebtUsd: r.badDebtUsd,
            extra: { depthFactor: round4(depth), proceedsUsd: round2(r.proceedsUsd), repaidUsd: round2(r.repaidUsd) },
          }),
        );
      }
    }
  }
  return scenario(
    'liquidity-cut',
    `Market liquidity falls ${cutPct}%`,
    `Every order-book level and AMM step keeps ${100 - cutPct}% of its size; price drops of ${marketDropsPct.map((d) => `${d}%`).join(' and ')} trigger liquidations into the thinner market, compared with full depth.`,
    [
      'Same gap move as the price-drop scenario, so the only difference is depth.',
      'Unsold collateral fetches nothing.',
      'The measured book has a deep bid wall next to the reference price; small liquidations fit inside it even at reduced depth.',
    ],
    variants,
  );
}

// ---------------------------------------------------------------------------
// 5. Issuer freeze
// ---------------------------------------------------------------------------

export function issuerFreeze(ctx: SimContext): ScenarioResult {
  const debt = totalDebt(ctx.portfolio);
  const variants: VariantResult[] = [];
  const cases: [string, string, boolean][] = [
    ['temporary', 'Freeze, lifted later', false],
    ['permanent', 'Freeze kept / clawback from the pool', true],
  ];
  for (const [id, label, permanent] of cases) {
    for (const [kind, name] of KINDS) {
      const oracle = oraclePriceUsd(kind, ctx.pool, 1, 0);
      variants.push(
        variant(ctx, {
          id: `${id}-${kind}`,
          label: `${label} · ${name}`,
          oracle: kind,
          oraclePriceUsd: oracle,
          marketPriceUsd: ctx.pool.refPriceUsd,
          liquidatablePositions: 0,
          liquidatedPositions: 0,
          blockedPositions: 0,
          unfilledPositions: 0,
          badDebtUsd: permanent ? debt : 0,
          extra: { debtAtRiskUsd: round2(debt), collateralLockedTokens: ctx.portfolio.reduce((s, p) => s + p.collateralTokens, 0) },
        }),
      );
    }
  }
  return scenario(
    'issuer-freeze',
    'The issuer freezes the token',
    'The SAC admin de-authorizes the pool contract (set_authorized(pool, false)): RWA can neither enter nor leave the pool. Liquidators would receive collateral they cannot withdraw or sell, so no auction is filled; borrowers cannot withdraw collateral either.',
    [
      'Prices are unaffected, so the adapter changes nothing here: the risk is priced by the h_iss haircut in c_factor, not by the oracle.',
      'Temporary: no bad debt, but every RWA position is stuck until the freeze ends.',
      'Permanent freeze or clawback of the pool\'s balance: the collateral is worth nothing to the pool, every borrower keeps the USDC, so all RWA-backed debt is bad debt.',
    ],
    variants,
  );
}

// ---------------------------------------------------------------------------
// YieldBlox replay
// ---------------------------------------------------------------------------

export interface YieldBloxInput {
  suppliedTokens: number;
  refPriceUsd: number;
  cFactor: number;
  capBps: number;
  typicalHardBandBps: number;
  wideHardBandBps: number;
  maxAgeSecs: number;
  sourceMultiple: number;
  availableUsdc: number;
  reportedBorrowUsdc: number;
}

/**
 * 22 Feb 2026: 13,003 USTRY supplied, the source price manipulated, 1,000,196.70
 * USDC borrowed. Same numbers as the adapter's contract tests (ref 1.05,
 * cap 2% = 1.071, c_factor 0.80, 14 decimals).
 */
export function yieldBlox(ctx: SimContext, y: YieldBloxInput): ScenarioResult {
  const decimals = ctx.pool.oracleDecimals;
  const ref = BigInt(Math.round(y.refPriceUsd * 100)) * 10n ** BigInt(decimals - 2);
  const base: AssetConfig = { mode: 'Guarded', refPrice: ref, capBps: y.capBps, hardBandBps: y.typicalHardBandBps, lowBandBps: 10_000, windowSecs: 0n, maxAgeSecs: BigInt(y.maxAgeSecs), maxRefStepBps: 0, minRefIntervalSecs: 3_600n };
  const wide: AssetConfig = { ...base, hardBandBps: y.wideHardBandBps };
  for (const c of [base, wide]) {
    if (!validateConfig(c)) throw new RangeError(`YieldBlox adapter config (cap ${c.capBps}, band ${c.hardBandBps} bps) is one set_asset_config would reject`);
  }
  const src = sourceUnits(ref, y.sourceMultiple);
  const cases: [string, string, OracleKind, bigint | null][] = [
    ['raw', 'No adapter (YieldBlox)', 'raw', rawPrice(src, 0n, NOW)],
    ['aegis-typical-band', `AegisFi adapter, hard band ${y.typicalHardBandBps / 100}%`, 'aegis', adapterPrice(base, src, 0n, NOW)],
    ['aegis-wide-band', `AegisFi adapter, hard band ${(y.wideHardBandBps / 100).toLocaleString('en-US')}% (cap only)`, 'aegis', adapterPrice(wide, src, 0n, NOW)],
  ];
  const variants = cases.map(([id, label, kind, p]) => {
    const oracle = p === null ? null : fromOracleUnits(p, decimals);
    const theoretical = oracle === null ? 0 : y.suppliedTokens * oracle * y.cFactor;
    const borrow = Math.min(theoretical, y.availableUsdc);
    // After the price returns, the attacker's collateral is worth suppliedTokens × ref.
    const collateralValue = y.suppliedTokens * y.refPriceUsd;
    const position: Position = { id: 0, collateralTokens: y.suppliedTokens, debtUsd: borrow, initialHealthFactor: Number.POSITIVE_INFINITY };
    const liquidatable = borrow > 0 && healthFactor(position, y.refPriceUsd, y.cFactor) < 1;
    // Audit fix: the seized USTRY is sold into the measured market (moved to the reference price), not valued at ref.
    const proceeds = liquidatable ? sellAndConsume(shiftLadder(ctx.ladder, y.refPriceUsd / ctx.pool.refPriceUsd), y.suppliedTokens).proceedsUsd : 0;
    const repaid = liquidatable ? Math.min(borrow, proceeds / (1 + ctx.liquidatorMargin)) : borrow;
    const bad = liquidatable ? borrow - repaid : 0;
    return variant(ctx, {
      id: `yieldblox-${id}`,
      label,
      oracle: kind,
      oraclePriceUsd: oracle,
      marketPriceUsd: y.refPriceUsd,
      liquidatablePositions: liquidatable ? 1 : 0,
      liquidatedPositions: liquidatable ? 1 : 0,
      blockedPositions: 0,
      unfilledPositions: 0,
      badDebtUsd: bad,
      extra: {
        theoreticalBorrowUsd: round2(theoretical),
        borrowUsd: round2(borrow),
        liquidationProceedsUsd: round2(proceeds),
        attackerProfitUsd: round2(Math.max(0, borrow - collateralValue)), // repay (0) or abandon the collateral
        capPriceUsd: fromOracleUnits(capPrice(base)!, decimals),
      },
    });
  });
  return scenario(
    'yieldblox',
    'YieldBlox replay (22 Feb 2026)',
    `${y.suppliedTokens.toLocaleString('en-US')} USTRY supplied at a source price ${y.sourceMultiple}× the reference (${y.refPriceUsd} USD); the attacker borrows the maximum and abandons the position. Reported loss: ${y.reportedBorrowUsdc.toLocaleString('en-US')} USDC borrowed.`,
    [
      `Pool liquidity capped at the reported borrow (${y.availableUsdc.toLocaleString('en-US')} USDC).`,
      `c_factor ${y.cFactor}, cap ${y.capBps / 100}% (cap price ${fromOracleUnits(capPrice(base)!, decimals)} USD), 14 oracle decimals: the adapter contract tests\' numbers.`,
      'Backstop coverage is measured against the Phase 4 testnet backstop, not YieldBlox\'s.',
      'The abandoned collateral is sold into the measured order book and AMMs, moved so their price matches the reference.',
      'D15: a price above the hard band is answered with the last good price or the cap, never None, so the typical band gives the same bound as the cap alone. Modelled with nothing stored (the worst case): had Blend read the honest 1.05 before, the adapter would answer 1.05.',
    ],
    variants,
  );
}
