/**
 * The extended stress suite: scenarios beyond the main report that stress the
 * adapter's bound from more angles. Every price still comes from the
 * line-for-line copy of the adapter in `adapter.ts` (through `model.ts`), so
 * the simulator and the contract stay identical.
 *
 * - multi-asset-pool: several collaterals at once (two guarded RWAs and the
 *   fixed-price USDC, D2), every source pushed; the bound is the sum of the
 *   per-asset bounds.
 * - gradual-manipulation: the source creeps up record by record across many
 *   confirmation windows (D11), with and without a keeper's stored price (D15).
 * - liquidity-crunch: an honest fall while the market's depth drains hour by
 *   hour (the fall itself passes at once, D14; the market cannot absorb it).
 * - nav-disagreement: how deep a push down must be before the NAV check (D17)
 *   holds it, and which NAV states stop it from holding anything.
 * - outage-expiry: a source outage longer than the standby lasts (D19): the
 *   answer becomes None again when `fallback_secs` ends.
 * - yieldblox-variants: the YieldBlox attack at different push sizes, hard
 *   bands and keeper states; the answer never exceeds the cap.
 * - flash-push: the source is pushed for a single record and falls back (a
 *   flash loan or one-block manipulation): the adapter's window keeps the answer
 *   at the honest price, the raw source does not.
 * - usdc-depeg: USDC leaves its peg while the adapter keeps it at 1 (D2, an
 *   accepted risk): how many positions the pool and the real market disagree on.
 * - sensitivity: one parameter at a time (cap, c_factor, supply cap, a wrong
 *   ref price); the bound `supply_cap × cap price × c_factor` is linear in each.
 *
 * Deterministic: no clock, no randomness, no I/O. The same inputs give the
 * same bytes (see `runExtended`).
 */
import { relative, dirname } from 'node:path';
import { capPrice, validateConfig, type AssetConfig } from './adapter.ts';
import { riskConfigSha256, type LoadedInputs } from './config.ts';
import { withNavCheck, type NavConfirm } from './d17.ts';
import { outagePrice, withStandby } from './d19.ts';
import { EXTENDED_SCENARIO_IDS } from './scenario-list.ts';
import {
  fromOracleUnits,
  healthFactor,
  liquidationRound,
  oraclePriceUsd,
  oracleWithHistory,
  sellAndConsume,
  shiftLadder,
  type NavRecord,
  type OracleKind,
  type PoolParams,
  type Position,
  type StoredGood,
  usdToOracleUnits,
  withoutWindow,
} from './model.ts';
import { round2, round4, scenario, variant, type ScenarioResult, type SimContext, type VariantResult, type YieldBloxInput } from './scenarios.ts';

const MAX_RECORDS = 12; // MAX_WINDOW_RECORDS

// ---------------------------------------------------------------------------
// Spec
// ---------------------------------------------------------------------------

/** One collateral (or the debt asset) of the multi-asset pool. */
export interface PoolAssetSpec {
  id: string;
  mode: 'Guarded' | 'Fixed';
  refPriceUsd: number;
  supplyCapTokens: number;
  cFactor: number;
  capBps: number;
  hardBandBps: number;
  lowBandBps: number;
  windowSecs: number;
  maxAgeSecs: number;
}

export interface ExtendedSpec {
  multiAsset: {
    /** The source of every asset is pushed to this multiple of its reference. */
    pushMultiple: number;
    /** Assets besides the pool's own RWA (which comes from the risk report). */
    others: PoolAssetSpec[];
  };
  gradual: { growthPerRecordPct: number[]; records: number };
  liquidityCrunch: { marketDropPct: number; hours: number; depthDecayPerHour: number[]; depthFloor: number };
  navDisagreement: { pushDownPcts: number[]; pushedFallPct: number };
  outageExpiry: { hours: number; marketDropPct: number; fallbackSecs: number[] };
  yieldbloxVariants: { multiples: number[] };
  flashPush: { multiples: number[]; honestRecords: number };
  usdcDepeg: { pegs: number[] };
  sensitivity: { capBps: number[]; cFactorScale: number[]; supplyCapScale: number[]; refPriceErrorPct: number[]; pushMultiple: number };
}

export const DEFAULT_EXTENDED_SPEC: ExtendedSpec = {
  multiAsset: {
    pushMultiple: 100,
    others: [
      { id: 'rwa-b', mode: 'Guarded', refPriceUsd: 1, supplyCapTokens: 40_000, cFactor: 0.7, capBps: 300, hardBandBps: 1_500, lowBandBps: 1_000, windowSecs: 3_600, maxAgeSecs: 900 },
      { id: 'usdc', mode: 'Fixed', refPriceUsd: 1, supplyCapTokens: 0, cFactor: 0, capBps: 0, hardBandBps: 0, lowBandBps: 0, windowSecs: 0, maxAgeSecs: 0 },
    ],
  },
  gradual: { growthPerRecordPct: [0.5, 2, 5], records: 72 },
  liquidityCrunch: { marketDropPct: 20, hours: 8, depthDecayPerHour: [0, 0.5, 0.9, 0.99], depthFloor: 0.001 },
  navDisagreement: { pushDownPcts: [1, 2, 3, 5, 10, 30], pushedFallPct: 30 },
  outageExpiry: { hours: 12, marketDropPct: 10, fallbackSecs: [0, 7_200, 21_600, 43_200] },
  yieldbloxVariants: { multiples: [2, 10, 100, 1_000] },
  flashPush: { multiples: [2, 10, 100, 1_000], honestRecords: 11 },
  usdcDepeg: { pegs: [0.8, 0.9, 0.95, 1.05, 1.1, 1.25] },
  sensitivity: { capBps: [100, 200, 300, 500, 1_000], cFactorScale: [0.5, 0.75, 1, 1.25], supplyCapScale: [0.5, 1, 2, 4], refPriceErrorPct: [-20, -10, 10, 20], pushMultiple: 100 },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The adapter config of a pool asset, in the pool's oracle decimals. */
export function assetConfig(a: PoolAssetSpec, decimals: number): AssetConfig {
  const ref = usdToOracleUnits(a.refPriceUsd, decimals);
  return {
    mode: a.mode,
    refPrice: ref,
    capBps: a.capBps,
    hardBandBps: a.hardBandBps,
    lowBandBps: a.mode === 'Fixed' ? 0 : a.lowBandBps,
    windowSecs: BigInt(a.windowSecs),
    maxAgeSecs: BigInt(a.maxAgeSecs),
    maxRefStepBps: 0,
    minRefIntervalSecs: 3_600n,
  };
}

/** A pool with another asset's adapter config but the same market and units. */
function poolFor(ctx: SimContext, adapter: AssetConfig, refPriceUsd: number, supplyCapTokens: number, cFactor: number): PoolParams {
  return { ...ctx.pool, adapter, refPriceUsd, supplyCapTokens, cFactor };
}

const kindName = (k: OracleKind) => (k === 'aegis' ? 'AegisFi adapter' : 'No adapter');

/** What an attacker can borrow against `tokens` at `oracleUsd` (None = reverts = nothing), limited by the pool's liquidity. */
function borrowAgainst(tokens: number, oracleUsd: number | null, cFactor: number): number {
  return oracleUsd === null ? 0 : tokens * oracleUsd * cFactor;
}

/** The attacker's bad debt once the price returns: the borrow minus what the abandoned collateral is worth at the reference. */
function badDebtAt(borrow: number, collateralValueUsd: number): number {
  return Math.max(0, borrow - collateralValueUsd);
}

function emptyVariant(ctx: SimContext, id: string, label: string, oracle: OracleKind, oraclePrice: number | null, market: number, badDebtUsd: number, extra: Record<string, number | string | null>): VariantResult {
  return variant(ctx, { id, label, oracle, oraclePriceUsd: oraclePrice, marketPriceUsd: market, liquidatablePositions: 0, liquidatedPositions: 0, blockedPositions: 0, unfilledPositions: 0, badDebtUsd, extra });
}

const flag = (b: boolean): number => (b ? 1 : 0);

// ---------------------------------------------------------------------------
// 1. Multi-asset pool
// ---------------------------------------------------------------------------

/**
 * The attacker supplies every collateral to the cap and borrows against the
 * prices the pool reads. With the adapter each asset's contribution is at most
 * `supply_cap × cap price × c_factor`, so the total is at most the sum of
 * those; the fixed-price USDC never moves at all.
 */
export function multiAssetPool(ctx: SimContext, spec: ExtendedSpec['multiAsset']): ScenarioResult {
  const d = ctx.pool.oracleDecimals;
  const liquidity = ctx.pool.poolSizeUsd * ctx.pool.maxUtil;
  const assets: { id: string; pool: PoolParams; fixed: boolean }[] = [{ id: 'rwa-a', pool: ctx.pool, fixed: false }];
  for (const o of spec.others) {
    const cfg = assetConfig(o, d);
    if (!validateConfig(cfg)) throw new RangeError(`multi-asset: config of ${o.id} is one set_asset_config would reject`);
    assets.push({ id: o.id, pool: poolFor(ctx, cfg, o.refPriceUsd, o.supplyCapTokens, o.cFactor), fixed: o.mode === 'Fixed' });
  }
  const collateral = assets.filter((a) => !a.fixed);
  const boundUsd = collateral.reduce((s, a) => s + a.pool.supplyCapTokens * fromOracleUnits(capPrice(a.pool.adapter)!, d) * a.pool.cFactor, 0);
  const honestUsd = collateral.reduce((s, a) => s + a.pool.supplyCapTokens * a.pool.refPriceUsd * a.pool.cFactor, 0);

  const run = (kind: OracleKind, pushed: Set<string>, id: string, label: string): VariantResult => {
    const extra: Record<string, number | string | null> = {};
    let capacity = 0;
    let collateralValue = 0;
    for (const a of assets) {
      const factor = pushed.has(a.id) ? spec.pushMultiple : 1;
      const p = oraclePriceUsd(kind, a.pool, factor, 0);
      extra[`price_${a.id}`] = p === null ? null : round4(p);
      if (a.fixed) continue;
      capacity += borrowAgainst(a.pool.supplyCapTokens, p, a.pool.cFactor);
      collateralValue += a.pool.supplyCapTokens * a.pool.refPriceUsd;
    }
    const borrow = Math.min(capacity, liquidity);
    return emptyVariant(ctx, id, label, kind, oraclePriceUsd(kind, ctx.pool, pushed.has('rwa-a') ? spec.pushMultiple : 1, 0), ctx.pool.refPriceUsd, badDebtAt(borrow, collateralValue), {
      ...extra,
      capacityUsd: round2(capacity),
      borrowUsd: round2(borrow),
      boundUsd: round2(boundUsd),
      withinBound: flag(capacity <= boundUsd * (1 + 1e-9)),
      liquidityUsd: round2(liquidity),
    });
  };
  const all = new Set(assets.map((a) => a.id));
  const onlyB = new Set(spec.others.filter((o) => o.mode === 'Guarded').map((o) => o.id).slice(0, 1));
  const variants: VariantResult[] = [];
  for (const kind of ['raw', 'aegis'] as const) {
    variants.push(run(kind, all, `pushall-${kind}`, `Every source ×${spec.pushMultiple} · ${kindName(kind)}`));
    variants.push(run(kind, onlyB, `pushone-${kind}`, `Only ${[...onlyB].join(',')} ×${spec.pushMultiple} · ${kindName(kind)}`));
  }
  return scenario(
    'multi-asset-pool',
    `Pool with ${collateral.length} RWA collaterals and fixed-price USDC, sources ×${spec.pushMultiple}`,
    'Every collateral is supplied to its cap and borrowed against at the price the pool reads. With the adapter the total capacity is at most the sum of the per-asset bounds; USDC stays at its reference (D2).',
    [
      `Pool liquidity ${round2(liquidity)} USD (pool size × max_util); the attacker borrows at most that.`,
      `Sum of per-asset bounds (supply_cap × cap price × c_factor): ${round2(boundUsd)} USD; at honest prices ${round2(honestUsd)} USD.`,
      'The abandoned collateral is valued at the reference price (the optimistic case for lenders); no order-book depth is assumed for the second asset.',
    ],
    variants,
  );
}

// ---------------------------------------------------------------------------
// 2. Gradual manipulation across windows
// ---------------------------------------------------------------------------

type GradualMode = 'aegis-keeper' | 'aegis-nokeeper' | 'raw';

/**
 * The source's record `i` is `(1 + g)^i × ref`; the adapter reads the newest
 * 12 records (D11). The keeper pokes every record, so its stored price is the
 * newest record at or below the hard band (D15). The honest market stays at
 * the reference throughout.
 */
export function gradualManipulation(ctx: SimContext, spec: ExtendedSpec['gradual']): ScenarioResult {
  const pool = ctx.pool;
  const res = pool.sourceResolutionSecs;
  const bandFactor = 1 + pool.adapter.hardBandBps / 10_000;
  const capUsd = fromOracleUnits(capPrice(pool.adapter)!, pool.oracleDecimals);
  const maxBorrowBound = pool.supplyCapTokens * capUsd * pool.cFactor;
  const liquidity = pool.poolSizeUsd * pool.maxUtil;
  const modes: [GradualMode, string][] = [
    ['aegis-keeper', 'AegisFi adapter, keeper pokes (D15)'],
    ['aegis-nokeeper', 'AegisFi adapter, nobody pokes'],
    ['raw', 'No adapter'],
  ];
  const variants: VariantResult[] = [];
  const series: Record<string, unknown>[] = [];
  for (const g of spec.growthPerRecordPct) {
    const factorAt = (j: number) => (j < 0 ? 1 : (1 + g / 100) ** j);
    const run = new Map<GradualMode, { max: number; atCap: number; aboveBand: number; prices: (number | null)[] }>();
    for (const [mode] of modes) run.set(mode, { max: 0, atCap: 0, aboveBand: 0, prices: [] });
    for (let i = 0; i <= spec.records; i++) {
      const factors = Array.from({ length: MAX_RECORDS }, (_, k) => factorAt(i - k));
      // The newest record (up to i) at or below the hard band: what the keeper stored.
      let j = i;
      while (j > 0 && factorAt(j) > bandFactor) j--;
      const stored: StoredGood = { factor: factorAt(j), ageSecs: (i - j) * res };
      for (const [mode] of modes) {
        const p =
          mode === 'raw'
            ? oracleWithHistory('raw', pool, factors)
            : oracleWithHistory('aegis', pool, factors, 0, pool.adapter, mode === 'aegis-keeper' ? stored : null);
        const r = run.get(mode)!;
        r.prices.push(p);
        if (p !== null) {
          r.max = Math.max(r.max, p);
          if (Math.abs(p - capUsd) < 1e-9) r.atCap++;
        }
        if (factorAt(i) > bandFactor) r.aboveBand++;
      }
    }
    for (const [mode, label] of modes) {
      const r = run.get(mode)!;
      const capacity = pool.supplyCapTokens * r.max * pool.cFactor;
      const borrow = Math.min(capacity, liquidity);
      variants.push(
        emptyVariant(ctx, `g${g}-${mode}`, `+${g}%/record · ${label}`, mode === 'raw' ? 'raw' : 'aegis', r.max, pool.refPriceUsd, badDebtAt(borrow, pool.supplyCapTokens * pool.refPriceUsd), {
          growthPerRecordPct: g,
          finalSourceUsd: round4(pool.refPriceUsd * factorAt(spec.records)),
          maxOracleUsd: round4(r.max),
          recordsAtCap: r.atCap,
          recordsAboveBand: r.aboveBand,
          capacityUsd: round2(capacity),
          borrowUsd: round2(borrow),
          boundUsd: round2(maxBorrowBound),
          withinBound: flag(capacity <= maxBorrowBound * (1 + 1e-9)),
        }),
      );
    }
    const keeper = run.get('aegis-keeper')!;
    const raw = run.get('raw')!;
    for (let i = 0; i <= spec.records; i += 6) {
      series.push({ growthPerRecordPct: g, record: i, hours: round4((i * res) / 3_600), sourceUsd: round4(pool.refPriceUsd * factorAt(i)), aegisKeeperUsd: keeper.prices[i] === null ? null : round4(keeper.prices[i]!), rawUsd: raw.prices[i] === null ? null : round4(raw.prices[i]!) });
    }
  }
  return scenario(
    'gradual-manipulation',
    `The source creeps up for ${round2((spec.records * res) / 3_600)} hours, window by window`,
    'Instead of one jump, an attacker walks the source up record by record, hoping every window finds the last one "confirmed". The adapter keeps answering at most the cap, however many windows pass.',
    [
      `One record every ${res} s; the adapter reads the newest ${MAX_RECORDS} (window ${pool.adapter.windowSecs} s).`,
      'The honest market stays at the reference; the attacker borrows the maximum at the highest price the pool read and abandons the position.',
      `Bound for the adapter: supply_cap × cap price × c_factor = ${round2(maxBorrowBound)} USD; liquidity ${round2(liquidity)} USD.`,
    ],
    variants,
    series,
  );
}

// ---------------------------------------------------------------------------
// 3. Liquidity crunch
// ---------------------------------------------------------------------------

/**
 * The market falls `marketDropPct` linearly over `hours` while its depth
 * drains by `decay` each hour (down to `depthFloor`). The adapter passes the
 * fall at once (D14), so every position under water is liquidated hour by
 * hour; what changes is how much the market pays for the collateral.
 */
export function liquidityCrunch(ctx: SimContext, spec: ExtendedSpec['liquidityCrunch']): ScenarioResult {
  const pool = ctx.pool;
  const factorAt = (h: number) => 1 - (spec.marketDropPct / 100) * (h / spec.hours);
  const variants: VariantResult[] = [];
  const series: Record<string, unknown>[] = [];
  for (const decay of spec.depthDecayPerHour) {
    let positions: Position[] = ctx.portfolio;
    let liquidated = 0;
    let liquidatable = 0;
    let unfilled = 0;
    let badDebt = 0;
    let finalOracle: number | null = null;
    let finalDepth = 1;
    for (let h = 1; h <= spec.hours; h++) {
      const f = factorAt(h);
      const depth = Math.max(spec.depthFloor, (1 - decay) ** h);
      const oracle = oraclePriceUsd('aegis', pool, f, 0);
      const round = liquidationRound({ positions, oraclePriceUsd: oracle, marketPriceUsd: pool.refPriceUsd * f, ladder: shiftLadder(ctx.ladder, f, depth), cFactor: pool.cFactor, liquidatorMargin: ctx.liquidatorMargin });
      positions = round.remaining;
      liquidated += round.liquidated;
      liquidatable += round.liquidatable;
      unfilled += round.unfilled;
      badDebt += round.badDebtUsd;
      finalOracle = oracle;
      finalDepth = depth;
      series.push({ decayPerHour: decay, hour: h, depthShare: round4(depth), oracleUsd: oracle === null ? null : round4(oracle), liquidated: round.liquidated, badDebtUsd: round2(round.badDebtUsd) });
    }
    variants.push(
      variant(ctx, {
        id: `decay${Math.round(decay * 100)}`,
        label: decay === 0 ? 'Depth holds' : `Depth falls ${Math.round(decay * 100)}% an hour`,
        oracle: 'aegis',
        oraclePriceUsd: finalOracle,
        marketPriceUsd: round4(pool.refPriceUsd * factorAt(spec.hours)),
        liquidatablePositions: liquidatable,
        liquidatedPositions: liquidated,
        blockedPositions: 0,
        unfilledPositions: unfilled,
        badDebtUsd: badDebt,
        extra: { decayPerHour: decay, finalDepthShare: round4(finalDepth), positionsLeft: positions.length },
      }),
    );
  }
  return scenario(
    'liquidity-crunch',
    `${spec.marketDropPct}% fall over ${spec.hours} hours while the market's depth drains`,
    'The adapter passes the honest fall at once, so liquidations are not delayed; the loss comes from a market that pays less each hour for the seized collateral.',
    [
      `Depth in hour h is (1 − decay)^h of today's measured depth, never below ${spec.depthFloor * 100}%; each hour sells into a fresh ladder at that depth (no recovery is modelled).`,
      'The same positions, liquidation margin and backstop as the main report.',
    ],
    variants,
    series,
  );
}

// ---------------------------------------------------------------------------
// 4. NAV disagreement
// ---------------------------------------------------------------------------

function wrongly(ctx: SimContext, oracle: number | null, market: number): number {
  if (oracle === null) return 0;
  return ctx.portfolio.filter((p) => healthFactor(p, oracle, ctx.pool.cFactor) < 1 && healthFactor(p, market, ctx.pool.cFactor) >= 1).length;
}

/**
 * One record pushed down (the market stays at the reference), read once.
 * D16 passes it at once (D14). D17 holds it at the NAV line if it is deeper
 * than the disagreement threshold and a NAV record backs the reference; a NAV
 * that is missing, stale or itself fallen changes the outcome.
 */
export function navDisagreement(ctx: SimContext, nc: NavConfirm, spec: ExtendedSpec['navDisagreement']): ScenarioResult {
  const pool = ctx.pool;
  const d17 = withNavCheck(pool, nc);
  const market = pool.refPriceUsd;
  const one = (pushPct: number, nav: NavRecord | null, config: AssetConfig): number | null => {
    const factors = Array.from({ length: MAX_RECORDS }, (_, i) => (i === 0 ? 1 - pushPct / 100 : 1));
    return oracleWithHistory('aegis', pool, factors, 0, config, null, nav);
  };
  const honestNav: NavRecord = { factor: 1, ageSecs: 3_600 };
  const row = (id: string, label: string, pushPct: number, nav: NavRecord | null, config: AssetConfig): VariantResult => {
    const o = one(pushPct, nav, config);
    return emptyVariantWithWrong(ctx, id, label, o, market, wrongly(ctx, o, market), {
      pushDownPct: pushPct,
      oracleFactor: o === null ? null : round4(o / pool.refPriceUsd),
      held: flag(o !== null && o > pool.refPriceUsd * (1 - pushPct / 100) + 1e-12),
    });
  };
  const variants: VariantResult[] = [];
  for (const pct of spec.pushDownPcts) {
    variants.push(row(`push${pct}-d16`, `−${pct}% pushed · D16 (no NAV)`, pct, null, pool.adapter));
    variants.push(row(`push${pct}-d17`, `−${pct}% pushed · D17, NAV at the reference`, pct, honestNav, d17));
  }
  const p = spec.pushedFallPct;
  variants.push(row('nav-marked-down', `−${p}% pushed · NAV marked down 2%`, p, { factor: 0.98, ageSecs: 3_600 }, d17));
  variants.push(row('nav-agrees', `−${p}% pushed · NAV fell by the same ${p}%`, p, { factor: 1 - p / 100, ageSecs: 3_600 }, d17));
  variants.push(row('nav-stale', `−${p}% pushed · NAV record older than nav_max_age`, p, { factor: 1, ageSecs: nc.navMaxAgeSecs + 1 }, d17));
  variants.push(row('nav-missing', `−${p}% pushed · no NAV record`, p, null, d17));
  variants.push(row('nav-pumped', `−${p}% pushed · NAV pumped ×1.5`, p, { factor: 1.5, ageSecs: 3_600 }, d17));
  return scenario(
    'nav-disagreement',
    'NAV disagreement: how deep a push down must be, and which NAV states stop it holding',
    'A single source record is pushed down while the market stays put. Shallow pushes pass (they cost the attacker the same as an honest move); deeper ones are held at the NAV line; a NAV that is missing, stale, or itself fallen never holds anything (D17: the NAV cannot lower a price).',
    [
      `disagree ${nc.disagreeBps / 100}%, NAV max age ${nc.navMaxAgeSecs} s; one pushed record read once, so the confirmation has not been reached.`,
      'wronglyLiquidatable counts positions liquidatable at the oracle price but healthy at the market price.',
    ],
    variants,
  );
}

function emptyVariantWithWrong(ctx: SimContext, id: string, label: string, oracle: number | null, market: number, wrong: number, extra: Record<string, number | string | null>): VariantResult {
  return variant(ctx, { id, label, oracle: 'aegis', oraclePriceUsd: oracle === null ? null : round4(oracle), marketPriceUsd: market, liquidatablePositions: wrong, liquidatedPositions: 0, blockedPositions: 0, unfilledPositions: 0, badDebtUsd: 0, extra: { ...extra, wronglyLiquidatable: wrong } });
}

// ---------------------------------------------------------------------------
// 5. Outage longer than the standby
// ---------------------------------------------------------------------------

/**
 * The source is silent for `hours` while the market falls. The standby (D19)
 * answers for `fallback_secs` after the stored price; later the answer is None
 * again (positions under water at the market cannot be liquidated).
 */
export function outageExpiry(ctx: SimContext, nc: NavConfirm, spec: ExtendedSpec['outageExpiry']): ScenarioResult {
  const pool = ctx.pool;
  const factorAt = (h: number) => 1 - (spec.marketDropPct / 100) * (h / spec.hours);
  const variants: VariantResult[] = [];
  const series: Record<string, unknown>[] = [];
  for (const fb of spec.fallbackSecs) {
    const config = fb === 0 ? withNavCheck(pool, nc) : withStandby(pool, nc, fb);
    let positions = ctx.portfolio;
    let liquidated = 0;
    let liquidatable = 0;
    let unfilled = 0;
    let badDebt = 0;
    let blocked = 0;
    let answered = 0;
    let firstNone: number | null = null;
    let last: number | null = null;
    for (let h = 0; h < spec.hours; h++) {
      const oracle = outagePrice(pool, config, h * 3_600, 1);
      if (oracle !== null && h > 0) answered += 3_600;
      if (oracle === null && h > 0) firstNone ??= h;
      const f = factorAt(h);
      const round = liquidationRound({ positions, oraclePriceUsd: oracle, marketPriceUsd: pool.refPriceUsd * f, ladder: shiftLadder(ctx.ladder, f), cFactor: pool.cFactor, liquidatorMargin: ctx.liquidatorMargin });
      positions = round.remaining;
      liquidated += round.liquidated;
      liquidatable += round.liquidatable;
      unfilled += round.unfilled;
      badDebt += round.badDebtUsd;
      blocked = Math.max(blocked, round.blocked);
      last = oracle;
      series.push({ fallbackSecs: fb, hour: h, marketUsd: round4(pool.refPriceUsd * f), oracleUsd: oracle === null ? null : round4(oracle), blocked: round.blocked });
    }
    variants.push(
      variant(ctx, {
        id: `fallback${fb}`,
        label: fb === 0 ? 'Standby off (D17)' : `Standby ${fb / 3_600} h (D19)`,
        oracle: 'aegis',
        oraclePriceUsd: last,
        marketPriceUsd: round4(pool.refPriceUsd * factorAt(spec.hours - 1)),
        liquidatablePositions: liquidatable,
        liquidatedPositions: liquidated,
        blockedPositions: blocked,
        unfilledPositions: unfilled,
        badDebtUsd: badDebt,
        extra: { fallbackSecs: fb, secondsAnswered: answered, firstNoneHour: firstNone },
      }),
    );
  }
  return scenario(
    'outage-expiry',
    `Source silent for ${spec.hours} hours; the standby lasts different lengths`,
    'The standby answers for fallback_secs and then stops; the stored price is old and the market has moved, so Blend reverts again and the pool is blocked until the source returns or governance acts.',
    [
      `Market falls ${spec.marketDropPct}% linearly over the outage; the NAV record is 1 h old and at the reference; the keeper stored the last fresh record at t = 0.`,
      'blocked = the most positions under water at the market while the oracle reverted in one hour.',
      'The standby cannot see the fall: while it answers, the pool still prices at the stored price (the runbook stops new borrowing, GOVERNANCE.md §3.6).',
    ],
    variants,
    series,
  );
}

// ---------------------------------------------------------------------------
// 6. YieldBlox variants
// ---------------------------------------------------------------------------

/**
 * The 22 Feb 2026 attack with other push sizes, the typical and the wide hard
 * band, and with the honest price already stored by a keeper (D15). The
 * answer is never above `ref × (1 + cap)`, so the borrow is never above
 * `supplied × cap price × c_factor`.
 */
export function yieldBloxVariants(ctx: SimContext, y: YieldBloxInput, spec: ExtendedSpec['yieldbloxVariants']): ScenarioResult {
  const d = ctx.pool.oracleDecimals;
  const ref = usdToOracleUnits(y.refPriceUsd, d, 2);
  const typical: AssetConfig = { mode: 'Guarded', refPrice: ref, capBps: y.capBps, hardBandBps: y.typicalHardBandBps, lowBandBps: 10_000, windowSecs: 0n, maxAgeSecs: BigInt(y.maxAgeSecs), maxRefStepBps: 0, minRefIntervalSecs: 3_600n };
  const wide: AssetConfig = { ...typical, hardBandBps: y.wideHardBandBps };
  for (const c of [typical, wide]) if (!validateConfig(c)) throw new RangeError('YieldBlox variants: an adapter config set_asset_config would reject');
  const capUsd = fromOracleUnits(capPrice(typical)!, d);
  const boundUsd = y.suppliedTokens * capUsd * y.cFactor;
  const collateralValue = y.suppliedTokens * y.refPriceUsd;
  const base: PoolParams = poolFor(ctx, typical, y.refPriceUsd, y.suppliedTokens, y.cFactor);
  const cases: { id: string; label: string; kind: OracleKind; config: AssetConfig; stored: StoredGood | null }[] = [
    { id: 'raw', label: 'No adapter', kind: 'raw', config: typical, stored: null },
    { id: 'typical', label: `Adapter, band ${y.typicalHardBandBps / 100}%`, kind: 'aegis', config: typical, stored: null },
    { id: 'wide', label: `Adapter, band ${(y.wideHardBandBps / 100).toLocaleString('en-US')}%`, kind: 'aegis', config: wide, stored: null },
    { id: 'wide-stored', label: `Adapter, band ${(y.wideHardBandBps / 100).toLocaleString('en-US')}%, honest price stored`, kind: 'aegis', config: wide, stored: { factor: 1, ageSecs: 300 } },
  ];
  const variants: VariantResult[] = [];
  for (const m of spec.multiples) {
    for (const c of cases) {
      const oracle = oracleWithHistory(c.kind, { ...base, adapter: c.config }, [m], 0, c.config, c.stored);
      const theoretical = borrowAgainst(y.suppliedTokens, oracle, y.cFactor);
      const borrow = Math.min(theoretical, y.availableUsdc);
      // The abandoned collateral is sold into the measured market (as in the main replay).
      const proceeds = borrow > 0 ? sellAndConsume(shiftLadder(ctx.ladder, y.refPriceUsd / ctx.pool.refPriceUsd), y.suppliedTokens).proceedsUsd : 0;
      const bad = borrow > 0 ? Math.max(0, borrow - proceeds / (1 + ctx.liquidatorMargin)) : 0;
      variants.push(
        emptyVariant(ctx, `x${m}-${c.id}`, `×${m} · ${c.label}`, c.kind, oracle, y.refPriceUsd, bad, {
          sourceMultiple: m,
          theoreticalBorrowUsd: round2(theoretical),
          borrowUsd: round2(borrow),
          boundUsd: round2(boundUsd),
          withinBound: flag(theoretical <= boundUsd * (1 + 1e-9)),
          attackerProfitUsd: round2(badDebtAt(borrow, collateralValue)),
        }),
      );
    }
  }
  return scenario(
    'yieldblox-variants',
    'YieldBlox variants: push size, hard band and keeper state',
    `${y.suppliedTokens.toLocaleString('en-US')} supplied at several push sizes. With the adapter the borrow stays at most ${round2(boundUsd)} USD (supplied × cap price × c_factor) whatever the push; without it the borrow grows with the push until the pool runs out of USDC.`,
    [
      `Pool liquidity ${y.availableUsdc.toLocaleString('en-US')} USDC; c_factor ${y.cFactor}; cap ${y.capBps / 100}% (cap price ${capUsd} USD).`,
      'Nothing stored in the typical and wide cases (the worst case, D15); with a keeper that read the honest price the answer is that price.',
      'A source ×2 is above the typical band (50%) but below the wide one: the wide band passes it until the cap clamps it.',
    ],
    variants,
  );
}

// ---------------------------------------------------------------------------
// 7. Flash push: one record, then back
// ---------------------------------------------------------------------------

/**
 * The source reports `m × ref` for a single record and the honest price in the
 * records before it (a flash loan or one-block manipulation that is gone by the
 * next record). The pool reads the newest answer once. Without the adapter that
 * answer is the pushed price; with it the confirmation window (D11) and the
 * stored honest price (D15) keep the answer at or below the cap price.
 */
export function flashPush(ctx: SimContext, spec: ExtendedSpec['flashPush']): ScenarioResult {
  const pool = ctx.pool;
  const records = Math.min(spec.honestRecords, MAX_RECORDS - 1);
  const liquidity = pool.poolSizeUsd * pool.maxUtil;
  const capUsd = fromOracleUnits(capPrice(pool.adapter)!, pool.oracleDecimals);
  const boundUsd = pool.supplyCapTokens * capUsd * pool.cFactor;
  const cases: { id: string; label: string; kind: OracleKind; config: AssetConfig }[] = [
    { id: 'raw', label: 'No adapter', kind: 'raw', config: pool.adapter },
    { id: 'band-only', label: 'Adapter, window off (D1 only)', kind: 'aegis', config: withoutWindow(pool.adapter) },
    { id: 'window', label: 'Adapter with the window', kind: 'aegis', config: pool.adapter },
  ];
  const variants: VariantResult[] = [];
  for (const m of spec.multiples) {
    const factors = [m, ...Array<number>(records).fill(1)];
    for (const c of cases) {
      const oracle = oracleWithHistory(c.kind, { ...pool, adapter: c.config }, factors, 0, c.config);
      const theoretical = borrowAgainst(pool.supplyCapTokens, oracle, pool.cFactor);
      const borrow = Math.min(theoretical, liquidity);
      const proceeds = borrow > 0 ? sellAndConsume(shiftLadder(ctx.ladder, 1), pool.supplyCapTokens).proceedsUsd : 0;
      const bad = borrow > 0 ? Math.max(0, borrow - proceeds / (1 + ctx.liquidatorMargin)) : 0;
      variants.push(
        emptyVariant(ctx, `x${m}-${c.id}`, `×${m} for one record · ${c.label}`, c.kind, oracle, pool.refPriceUsd, bad, {
          sourceMultiple: m,
          oracleMultiple: oracle === null ? null : round4(oracle / pool.refPriceUsd),
          theoreticalBorrowUsd: round2(theoretical),
          borrowUsd: round2(borrow),
          boundUsd: round2(boundUsd),
          withinBound: flag(c.kind === 'raw' ? false : theoretical <= boundUsd * (1 + 1e-9)),
        }),
      );
    }
  }
  return scenario(
    'flash-push',
    'Flash push: the source is pushed for one record and falls back',
    `The pool supplies ${pool.supplyCapTokens.toLocaleString('en-US')} tokens to the cap and borrows against the one answer it reads while the push lasts. The raw source answers the pushed price; the adapter's window ignores a record that nothing confirms, and in no case does it answer above the cap price (bound ${round2(boundUsd)} USD).`,
    [
      `The ${records} records before the push are honest (1 × ref), one every ${pool.sourceResolutionSecs} s; the adapter sees them through prices() (D11) and a keeper has stored them (D15).`,
      `Borrowing is also limited by the pool's liquidity: size × max_util = ${round2(liquidity)} USD.`,
      'A real flash loan cannot move a Reflector price; this models a source that follows a manipulable market for one record.',
    ],
    variants,
  );
}

// ---------------------------------------------------------------------------
// 8. USDC de-peg
// ---------------------------------------------------------------------------

/**
 * D2: the adapter never asks the source for USDC, it answers the reference
 * price (1 USD). If USDC really trades at `p`, the pool keeps valuing debt at 1.
 * Positions whose real health (debt at `p`) and pool health disagree are counted,
 * and the real shortfall of those the pool will not liquidate (collateral at the
 * market price below the debt at `p`) is the bad debt shown. Without the adapter
 * the pool reads USDC at `p` too, so the liquidations are right.
 */
export function usdcDepeg(ctx: SimContext, spec: ExtendedSpec['usdcDepeg']): ScenarioResult {
  const pool = ctx.pool;
  const variants: VariantResult[] = [];
  for (const p of spec.pegs) {
    for (const [kind, label] of [['aegis', 'USDC fixed at 1 (D2)'], ['raw', 'USDC read from the source'] ] as const) {
      const debtPrice = kind === 'aegis' ? 1 : p;
      let liquidatable = 0;
      let hidden = 0;
      let shortfall = 0;
      for (const pos of ctx.portfolio) {
        const poolHf = healthFactor(pos, pool.refPriceUsd, pool.cFactor) / debtPrice;
        const realHf = healthFactor(pos, pool.refPriceUsd, pool.cFactor) / p;
        if (poolHf < 1) liquidatable++;
        if (poolHf >= 1) {
          if (realHf < 1) hidden++;
          shortfall += Math.max(0, pos.debtUsd * p - pos.collateralTokens * pool.refPriceUsd);
        }
      }
      variants.push(
        variant(ctx, {
          id: `p${Math.round(p * 100)}-${kind}`,
          label: `USDC at ${p.toFixed(2)} · ${label}`,
          oracle: kind,
          oraclePriceUsd: pool.refPriceUsd,
          marketPriceUsd: pool.refPriceUsd,
          liquidatablePositions: liquidatable,
          liquidatedPositions: liquidatable,
          blockedPositions: 0,
          unfilledPositions: 0,
          badDebtUsd: shortfall,
          extra: { usdcPriceUsd: p, poolDebtPriceUsd: debtPrice, positionsHealthyInPoolButNotInMarket: hidden, lendersLossIfPegLostUsd: round2(p < 1 ? pool.poolSizeUsd * (1 - p) : 0) },
        }),
      );
    }
  }
  return scenario(
    'usdc-depeg',
    'USDC leaves its peg while the adapter keeps it at 1 USD',
    'A USDC above 1 makes real debt larger than the pool thinks: positions that are under water in the market are not liquidated (hidden). A USDC below 1 makes the pool liquidate nothing wrongly and costs the lenders, not the borrowers; no oracle setting changes that.',
    [
      'Liquidated positions are assumed to clear with no loss: the USDC move, not the collateral, is the cause.',
      'Bad debt is only the real shortfall: debt at the real USDC price minus the collateral at the market price, for positions the pool does not liquidate.',
      'The monitor raises FIXED_PEG_BREAK when the source prices USDC outside 0.99 to 1.01 (THREAT-MODEL A5); this scenario shows what that alarm is for.',
    ],
    variants,
  );
}

// ---------------------------------------------------------------------------
// 9. Sensitivity
// ---------------------------------------------------------------------------

/**
 * One parameter at a time, the others as in the risk report: the bound
 * `supply_cap × cap price × c_factor` and the borrow of a push to
 * `pushMultiple × ref`. Both are linear in every parameter; the table says by
 * how much a mistake in each moves the worst case.
 */
export function sensitivity(ctx: SimContext, spec: ExtendedSpec['sensitivity']): ScenarioResult {
  const pool = ctx.pool;
  const d = pool.oracleDecimals;
  const baseCap = fromOracleUnits(capPrice(pool.adapter)!, d);
  const baseBound = pool.supplyCapTokens * baseCap * pool.cFactor;
  const liquidity = pool.poolSizeUsd * pool.maxUtil;
  const variants: VariantResult[] = [];
  const point = (id: string, label: string, p: { capBps: number; cFactor: number; supply: number; refScale: number }) => {
    const ref = usdToOracleUnits(pool.refPriceUsd * p.refScale, d);
    const config: AssetConfig = { ...pool.adapter, refPrice: ref, capBps: p.capBps, hardBandBps: Math.max(pool.adapter.hardBandBps, p.capBps) };
    if (!validateConfig(config)) throw new RangeError(`sensitivity: ${label} is a config set_asset_config would reject`);
    const oracle = oracleWithHistory('aegis', { ...pool, adapter: config, refPriceUsd: pool.refPriceUsd * p.refScale }, [spec.pushMultiple], 0, config, null);
    const bound = p.supply * fromOracleUnits(capPrice(config)!, d) * p.cFactor;
    const borrow = Math.min(borrowAgainst(p.supply, oracle, p.cFactor), liquidity);
    variants.push(
      emptyVariant(ctx, id, label, 'aegis', oracle, pool.refPriceUsd, 0, {
        boundUsd: round2(bound),
        borrowUsd: round2(borrow),
        boundVsBaselinePct: round2((bound / baseBound - 1) * 100),
        withinBound: flag(borrow <= bound * (1 + 1e-9)),
      }),
    );
  };
  point('baseline', 'Baseline (the risk report)', { capBps: pool.adapter.capBps, cFactor: pool.cFactor, supply: pool.supplyCapTokens, refScale: 1 });
  for (const c of spec.capBps) point(`cap${c}`, `cap ${c / 100}%`, { capBps: c, cFactor: pool.cFactor, supply: pool.supplyCapTokens, refScale: 1 });
  for (const s of spec.cFactorScale) point(`c${s}`, `c_factor ×${s} (${round4(pool.cFactor * s)})`, { capBps: pool.adapter.capBps, cFactor: Math.min(1, pool.cFactor * s), supply: pool.supplyCapTokens, refScale: 1 });
  for (const s of spec.supplyCapScale) point(`s${s}`, `supply cap ×${s}`, { capBps: pool.adapter.capBps, cFactor: pool.cFactor, supply: pool.supplyCapTokens * s, refScale: 1 });
  for (const e of spec.refPriceErrorPct) point(`ref${e}`, `ref price ${e > 0 ? '+' : ''}${e}% wrong`, { capBps: pool.adapter.capBps, cFactor: pool.cFactor, supply: pool.supplyCapTokens, refScale: 1 + e / 100 });
  return scenario(
    'sensitivity',
    'Sensitivity of the borrow bound to each parameter',
    `Baseline bound ${round2(baseBound)} USD. A push to ×${spec.pushMultiple} borrows exactly the bound in every row (the cap clamps it); the rows show how far a wrong parameter moves the bound itself.`,
    [
      'One parameter changes per row; the others stay as in the risk report.',
      'A wrong ref price moves the bound one for one: the ref is the number the 7-day queue and the ref updater (D13) protect.',
      `Borrowing is also limited by the pool's liquidity: ${round2(liquidity)} USD.`,
    ],
    variants,
  );
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export const EXTENDED_REPORT_SCHEMA = 'aegisfi.simulation-extended';
export const EXTENDED_REPORT_VERSION = '1.1.0';

export interface ExtendedReport {
  schema: typeof EXTENDED_REPORT_SCHEMA;
  schemaVersion: typeof EXTENDED_REPORT_VERSION;
  /** null unless the caller passes a time: the report has no clock of its own. */
  generatedAt: string | null;
  /** Paths relative to the config file's directory, not the working directory. */
  inputs: { card: string; riskReport: string; snapshot: { simConfigSha256: string; riskConfigSha256: string } };
  scenarios: ScenarioResult[];
}

/**
 * Runs the extended suite. Deterministic: the same inputs and spec give
 * identical JSON (no clock, no randomness; `now` only stamps `generatedAt`).
 */
export function runExtended(inputs: LoadedInputs, spec: ExtendedSpec = DEFAULT_EXTENDED_SPEC, now?: Date): ExtendedReport {
  const ctx = inputs.context;
  const nc = inputs.config.scenarios.navConfirm;
  const scenarios = [
    multiAssetPool(ctx, spec.multiAsset),
    gradualManipulation(ctx, spec.gradual),
    liquidityCrunch(ctx, spec.liquidityCrunch),
    navDisagreement(ctx, nc, spec.navDisagreement),
    outageExpiry(ctx, nc, spec.outageExpiry),
    yieldBloxVariants(ctx, inputs.config.yieldblox, spec.yieldbloxVariants),
    flashPush(ctx, spec.flashPush),
    usdcDepeg(ctx, spec.usdcDepeg),
    sensitivity(ctx, spec.sensitivity),
  ];
  if (scenarios.map((s) => s.id).join() !== EXTENDED_SCENARIO_IDS.join()) throw new Error('EXTENDED_SCENARIO_IDS does not match the scenarios runExtended produces');
  const base = dirname(inputs.configPath);
  const rel = (p: string) => relative(base, p).replaceAll('\\', '/');
  return {
    schema: EXTENDED_REPORT_SCHEMA,
    schemaVersion: EXTENDED_REPORT_VERSION,
    generatedAt: now ? now.toISOString() : null,
    inputs: { card: rel(inputs.cardPath), riskReport: rel(inputs.reportPath), snapshot: { simConfigSha256: inputs.configSha256, riskConfigSha256: riskConfigSha256(inputs.riskConfig) } },
    scenarios,
  };
}

/** A short human summary of the extended suite (stderr). */
export function extendedSummary(r: ExtendedReport): string {
  const lines: string[] = [];
  for (const sc of r.scenarios) {
    lines.push(sc.title);
    for (const v of sc.variants) {
      const borrow = v.extra?.['borrowUsd'];
      lines.push(`  ${v.label.padEnd(58)} liquidated ${String(v.liquidatedPositions).padStart(2)}  bad debt ${v.badDebtUsd.toLocaleString('en-US').padStart(12)}${borrow !== undefined ? `  borrow ${Number(borrow).toLocaleString('en-US')}` : ''}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
