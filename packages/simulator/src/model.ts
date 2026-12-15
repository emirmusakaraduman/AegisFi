/**
 * Pool, portfolio and liquidation model for the stress tests.
 *
 * Prices reach the pool only through `src/adapter.ts` (the contract's logic)
 * or, for the "no adapter" comparison, as the raw source price with Blend's
 * own checks. Accounting is in USD floats; the debt asset (USDC) is worth 1.
 *
 * Liquidation follows Blend v2 (docs/INTERFACES.md §5): a position with
 * HF < 1 at the oracle price can be auctioned; the liquidator takes the
 * collateral (here: all of it) and sells it into the market. Blend's auction
 * lowers the bid the liquidator repays until the lot is worth it, so the
 * liquidator repays at most proceeds / (1 + margin); any liability left on a
 * position without collateral is bad debt, which the backstop covers.
 */
import type { UsdLevel } from '@aegisfi/risk-engine';
import { adapterPrice, bandOf, rawPrice, storable, type AssetConfig, type PriceData } from './adapter.ts';

export interface Position {
  id: number;
  collateralTokens: number;
  debtUsd: number;
  /** Health factor at the reference price when the scenario starts. */
  initialHealthFactor: number;
}

export interface PoolParams {
  cFactor: number;
  supplyCapTokens: number;
  poolSizeUsd: number;
  maxUtil: number;
  refPriceUsd: number;
  oracleDecimals: number;
  /** The RWA's adapter config (Guarded). */
  adapter: AssetConfig;
  /** Seconds between the source's records (Reflector: 300). */
  sourceResolutionSecs: number;
}

/** Synthetic portfolio: health factors evenly spread over [min, max] at the reference price. */
export function syntheticPortfolio(args: { positions: number; minHealthFactor: number; maxHealthFactor: number; collateralTokensPerPosition: number; refPriceUsd: number; cFactor: number }): Position[] {
  const { positions: n, minHealthFactor: lo, maxHealthFactor: hi } = args;
  if (!(Number.isInteger(n) && n >= 2)) throw new Error('portfolio needs at least 2 positions');
  if (!(lo >= 1 && hi > lo)) throw new Error('need 1 <= minHealthFactor < maxHealthFactor');
  return Array.from({ length: n }, (_, i) => {
    const hf = lo + ((hi - lo) * i) / (n - 1);
    const q = args.collateralTokensPerPosition;
    return { id: i + 1, collateralTokens: q, debtUsd: (q * args.refPriceUsd * args.cFactor) / hf, initialHealthFactor: hf };
  });
}

export function totalDebt(positions: Position[]): number {
  return positions.reduce((s, p) => s + p.debtUsd, 0);
}

/** Health factor with the debt asset at 1 USD and l_factor 1. */
export function healthFactor(p: Position, priceUsd: number, cFactor: number): number {
  return p.debtUsd === 0 ? Number.POSITIVE_INFINITY : (p.collateralTokens * priceUsd * cFactor) / p.debtUsd;
}

// ---------------------------------------------------------------------------
// Oracle
// ---------------------------------------------------------------------------

/** How the pool reads the RWA price. */
export type OracleKind = 'aegis' | 'raw';

/** Simulation clock: an arbitrary ledger time. */
export const NOW = 1_800_000_000n;

/**
 * Source price as a multiple of the adapter's `ref_price`, exactly in oracle
 * units: `ref × round(factor × 1e9) / 1e9`. Keeps band and cap edges exact.
 */
export function sourceUnits(refPrice: bigint, factor: number): bigint {
  if (!Number.isFinite(factor)) throw new Error(`price factor ${factor} is not finite`);
  return (refPrice * BigInt(Math.round(factor * 1e9))) / 1_000_000_000n;
}

/**
 * A USD price as oracle units, rounded to `gridDigits` decimals (never more than the oracle has).
 * Throws instead of returning 0 or failing with a RangeError deep inside BigInt: a price that
 * rounds to 0 at this grid (below 0.0001 USD for the default grid) cannot be a ref_price.
 */
export function usdToOracleUnits(usd: number, decimals: number, gridDigits = 4): bigint {
  if (!Number.isFinite(usd) || !(usd > 0)) throw new RangeError(`price ${usd} USD must be a positive number`);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 30) throw new RangeError(`oracle decimals ${decimals} must be an integer in [0, 30]`);
  const digits = Math.min(gridDigits, decimals);
  const units = BigInt(Math.round(usd * 10 ** digits)) * 10n ** BigInt(decimals - digits);
  if (units <= 0n) throw new RangeError(`price ${usd} USD is below the ${10 ** -digits} USD resolution of this model and would become ref_price 0`);
  return units;
}

export function fromOracleUnits(v: bigint, decimals: number): number {
  return Number(v) / 10 ** decimals;
}

/**
 * The RWA price (USD) Blend uses when the source reports `factor × ref`,
 * `ageSecs` old: through the adapter or raw. null = Blend's transaction reverts.
 */
export function oraclePriceUsd(kind: OracleKind, pool: PoolParams, factor: number, ageSecs: number): number | null {
  return oraclePriceUsdAt(kind, pool, sourceUnits(pool.adapter.refPrice, factor), ageSecs);
}

/** Same, for a source price given exactly in oracle units. */
export function oraclePriceUsdAt(kind: OracleKind, pool: PoolParams, src: bigint, ageSecs: number): number | null {
  const age = BigInt(Math.round(ageSecs));
  const p = kind === 'aegis' ? adapterPrice(pool.adapter, src, age, NOW) : rawPrice(src, age, NOW);
  return p === null ? null : fromOracleUnits(p, pool.oracleDecimals);
}

/**
 * The RWA price Blend uses when the source's records, newest first, are
 * `factors × ref`, one every `resolutionSecs` (the newest `ageSecs` old).
 * The adapter sees them through `prices()` for its confirmation window (D11);
 * the raw source only shows the newest.
 */
/**
 * The adapter's stored last good price (D15, D16) for a record history:
 * unless given, the newest older record at or below the hard band, clamped
 * to the cap, as a keeper's `poke` stores it (every record is assumed poked;
 * `lastprice` itself stores nothing since D16). `{ factor, ageSecs }` gives
 * it explicitly (a hold longer than the records).
 */
export interface StoredGood {
  factor: number;
  ageSecs: number;
}

/** A NAV record for the D17 check: `factor` × the reference, `ageSecs` old. */
export interface NavRecord {
  factor: number;
  ageSecs: number;
}

export function oracleWithHistory(kind: OracleKind, pool: PoolParams, factors: number[], ageSecs = 0, config: AssetConfig = pool.adapter, stored: StoredGood | null | 'derive' = 'derive', nav: NavRecord | null = null): number | null {
  if (factors.length === 0) throw new Error('need at least the latest record');
  const ref = config.refPrice;
  const latest = sourceUnits(ref, factors[0]!);
  const age = BigInt(Math.round(ageSecs));
  if (kind === 'raw') {
    const p = rawPrice(latest, age, NOW);
    return p === null ? null : fromOracleUnits(p, pool.oracleDecimals);
  }
  const history: PriceData[] = factors.slice(1).map((f, i) => ({
    price: sourceUnits(ref, f),
    timestamp: NOW - age - BigInt((i + 1) * pool.sourceResolutionSecs),
  }));
  let good: PriceData | null = null;
  if (stored === 'derive') {
    const r = history.find((h) => {
      const b = bandOf(config, h.price);
      return b === 'Inside' || b === 'Below';
    });
    // What poke stored at the time: fresh then, so `storable` at its own timestamp.
    good = r === undefined ? null : storable(config, r, r.timestamp);
  } else if (stored !== null) {
    good = { price: sourceUnits(ref, stored.factor), timestamp: NOW - BigInt(Math.round(stored.ageSecs)) };
  }
  const navData = nav === null ? null : { price: sourceUnits(ref, nav.factor), timestamp: NOW - BigInt(Math.round(nav.ageSecs)) };
  const p = adapterPrice(config, latest, age, NOW, history, good, navData);
  return p === null ? null : fromOracleUnits(p, pool.oracleDecimals);
}

/** The adapter config with the confirmation window off (the D1 behaviour). */
export function withoutWindow(c: AssetConfig): AssetConfig {
  return { ...c, windowSecs: 0n, lowBandBps: 10_000 };
}

// ---------------------------------------------------------------------------
// Blend v2 liquidation auctions (blend-contracts-v2 0bf9b74)
// ---------------------------------------------------------------------------

/** `auction.rs:212`: the lot and the bid modifiers move 0.5% per ledger. */
export const AUCTION_STEP = 0.005;

/**
 * `auction.rs:213-226`: for the first 200 ledgers the lot grows 0 → 100%
 * with the bid at 100%; then the bid falls 100 → 0% by ledger 400.
 */
export function auctionModifiers(block: number): { lot: number; bid: number } {
  if (block > 200) return { lot: 1, bid: block < 400 ? 1 - (block - 200) * AUCTION_STEP : 0 };
  return { lot: block * AUCTION_STEP, bid: 1 };
}

export interface LiquidationQuote {
  /** Share of the liabilities auctioned, 0..1. */
  percent: number;
  /** Collateral tokens in the lot. */
  lotTokens: number;
  /** Liability (USD) in the bid. */
  bidUsd: number;
  full: boolean;
}

/**
 * `user_liquidation_auction.rs` (create): incentive = 1 + (1 − c_factor) / 2
 * with the debt's l_factor at 1; lot = min(collateral, liability × percent ×
 * incentive / price). A partial liquidation must leave HF in [1.03, 1.15]; a
 * full one (percent > 95) is allowed if 95% would take all collateral or
 * leave HF ≤ 1.15. The liquidator asks for the largest valid percent.
 */
export function liquidationQuote(p: Position, oraclePriceUsd: number, cFactor: number): LiquidationQuote | null {
  const value = p.collateralTokens * oraclePriceUsd;
  if (!(value > 0) || !(p.debtUsd > 0)) return null;
  const incentive = 1 + (1 - cFactor) / 2;
  const lotShare = (pct: number) => Math.min(1, (p.debtUsd * pct * incentive) / value);
  const hfAfter = (pct: number) => {
    const debt = p.debtUsd * (1 - pct);
    return debt <= 0 ? Number.POSITIVE_INFINITY : ((p.collateralTokens * (1 - lotShare(pct))) * oraclePriceUsd * cFactor) / debt;
  };
  for (let pct = 100; pct >= 1; pct--) {
    const f = pct / 100;
    if (pct > 95) {
      if (lotShare(0.95) >= 1 || hfAfter(0.95) <= 1.15) return { percent: 1, lotTokens: p.collateralTokens, bidUsd: p.debtUsd, full: true };
      continue;
    }
    const hf = hfAfter(f);
    if (hf >= 1.03 && hf <= 1.15) return { percent: f, lotTokens: p.collateralTokens * lotShare(f), bidUsd: p.debtUsd * f, full: false };
  }
  return null;
}

/** Proceeds of selling `amount` into a ladder without consuming it. */
export function peekSale(ladder: UsdLevel[], amount: number): number {
  let remaining = amount;
  let proceeds = 0;
  for (const l of ladder) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, l.amount);
    proceeds += take * l.price;
    remaining -= take;
  }
  return proceeds;
}

export interface AuctionFill {
  /** Ledgers after creation; null = never worth filling. */
  block: number | null;
  lotTokens: number;
  repaidUsd: number;
  proceedsUsd: number;
}

/**
 * The first ledger at which selling the scaled lot into the market pays the
 * scaled bid plus the liquidator's margin. The ladder is consumed by the fill.
 */
export function fillAuction(q: LiquidationQuote, ladder: UsdLevel[], margin: number): AuctionFill {
  for (let block = 1; block <= 400; block++) {
    const m = auctionModifiers(block);
    const lot = q.lotTokens * m.lot;
    const owed = q.bidUsd * m.bid * (1 + margin);
    const proceeds = lot > 0 ? peekSale(ladder, lot) : 0;
    // A lot that sells for nothing is not worth a transaction even when the bid is 0.
    if (proceeds > 0 && proceeds >= owed) {
      const sale = sellAndConsume(ladder, lot);
      return { block, lotTokens: lot, repaidUsd: q.bidUsd * m.bid, proceedsUsd: sale.proceedsUsd };
    }
  }
  return { block: null, lotTokens: 0, repaidUsd: 0, proceedsUsd: 0 };
}

// ---------------------------------------------------------------------------
// Market
// ---------------------------------------------------------------------------

/** The market moved by `priceFactor` and its depth scaled by `depthFactor`. */
export function shiftLadder(ladder: UsdLevel[], priceFactor: number, depthFactor = 1): UsdLevel[] {
  return ladder.map((l) => ({ price: l.price * priceFactor, amount: l.amount * depthFactor }));
}

/** Sell into a ladder, consuming its levels (later sales see what is left). */
export function sellAndConsume(ladder: UsdLevel[], amount: number): { proceedsUsd: number; unsold: number } {
  let remaining = amount;
  let proceeds = 0;
  for (const l of ladder) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, l.amount);
    proceeds += take * l.price;
    l.amount -= take;
    remaining -= take;
  }
  return { proceedsUsd: proceeds, unsold: Math.max(0, remaining) };
}

// ---------------------------------------------------------------------------
// Liquidation round
// ---------------------------------------------------------------------------

export interface RoundResult {
  /** HF < 1 at the oracle price. */
  liquidatable: number;
  /** Auctions filled (the liquidator repaid something). */
  liquidated: number;
  /** HF < 1 at the market price but the oracle reverts (None): nothing can be liquidated. */
  blocked: number;
  /** Liquidatable but no liquidator would fill (collateral fetches nothing). */
  unfilled: number;
  repaidUsd: number;
  badDebtUsd: number;
  proceedsUsd: number;
  /** Positions left open (not liquidated). */
  remaining: Position[];
}

/**
 * One liquidation round at an oracle price (null = Blend reverts) against a
 * market ladder (consumed). Worst positions are liquidated first.
 */
export function liquidationRound(args: {
  positions: Position[];
  oraclePriceUsd: number | null;
  marketPriceUsd: number;
  ladder: UsdLevel[];
  cFactor: number;
  liquidatorMargin: number;
  /** Liquidators cannot sell the collateral (issuer freeze / clawback). */
  collateralUnsellable?: boolean;
}): RoundResult {
  const r: RoundResult = { liquidatable: 0, liquidated: 0, blocked: 0, unfilled: 0, repaidUsd: 0, badDebtUsd: 0, proceedsUsd: 0, remaining: [] };
  // Highest debt per collateral token (lowest health factor) first.
  const sorted = [...args.positions].sort((a, b) => b.debtUsd / b.collateralTokens - a.debtUsd / a.collateralTokens);
  for (const p of sorted) {
    if (args.oraclePriceUsd === null) {
      if (healthFactor(p, args.marketPriceUsd, args.cFactor) < 1) r.blocked++;
      r.remaining.push(p);
      continue;
    }
    if (healthFactor(p, args.oraclePriceUsd, args.cFactor) >= 1) {
      r.remaining.push(p);
      continue;
    }
    r.liquidatable++;
    const proceeds = args.collateralUnsellable ? 0 : sellAndConsume(args.ladder, p.collateralTokens).proceedsUsd;
    const repaid = Math.min(p.debtUsd, proceeds / (1 + args.liquidatorMargin));
    if (repaid <= 0) {
      // Nobody fills: the liability stays against collateral worth nothing to anyone.
      r.unfilled++;
      r.badDebtUsd += p.debtUsd;
      continue;
    }
    r.liquidated++;
    r.proceedsUsd += proceeds;
    r.repaidUsd += repaid;
    r.badDebtUsd += p.debtUsd - repaid;
  }
  return r;
}

// ---------------------------------------------------------------------------
// Backstop
// ---------------------------------------------------------------------------

export interface Coverage {
  backstopUsd: number;
  /** Share of the bad debt the backstop can cover, 0..1 (1 when there is none). */
  coverage: number;
  /** Bad debt left to lenders. */
  uncoveredUsd: number;
}

export function backstopCoverage(badDebtUsd: number, backstopUsd: number): Coverage {
  if (!(badDebtUsd > 1e-9)) return { backstopUsd, coverage: 1, uncoveredUsd: 0 };
  return { backstopUsd, coverage: Math.min(1, backstopUsd / badDebtUsd), uncoveredUsd: Math.max(0, badDebtUsd - backstopUsd) };
}
