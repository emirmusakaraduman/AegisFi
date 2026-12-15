import type { HorizonLiquidityPool } from './horizon.ts';

/** A constant-product pool (classic, Soroswap or Aquarius) seen from the token's side. */
export interface AmmPoolView {
  id: string;
  /**
   * `classic`: Horizon liquidity pool; `soroswap`: Soroswap pair contract (1.3.0);
   * `aquarius`: Aquarius constant-product pool (1.4.0).
   */
  protocol: 'classic' | 'soroswap' | 'aquarius';
  feeBp: number;
  /** The other reserve asset, `native` or `CODE:ISSUER`. */
  counter: string;
  tokenReserve: number;
  counterReserve: number;
  /** Spot price in counter per token (fees ignored). */
  spotPrice: number | null;
  /** Classic pools only. */
  totalShares: number | null;
  trustlines: number | null;
}

/** Project a Horizon pool onto the token, or null if the token is not one of its reserves. */
export function poolView(pool: HorizonLiquidityPool, token: string): AmmPoolView | null {
  const mine = pool.reserves.find((r) => r.asset === token);
  const other = pool.reserves.find((r) => r.asset !== token);
  if (!mine || !other) return null;
  const tokenReserve = Number(mine.amount);
  const counterReserve = Number(other.amount);
  return {
    id: pool.id,
    protocol: 'classic',
    feeBp: pool.fee_bp,
    counter: other.asset,
    tokenReserve,
    counterReserve,
    spotPrice: tokenReserve > 0 ? counterReserve / tokenReserve : null,
    totalShares: Number(pool.total_shares),
    trustlines: Number(pool.total_trustlines),
  };
}

/**
 * Soroswap charges 0.3% on the input (soroswap/core 6eade008,
 * `contracts/pair/src/lib.rs` swap: fee = ceil(amount_in × 3 / 1000)).
 */
export const SOROSWAP_FEE_BP = 30;

/** A Soroswap pair seen from the token's side; reserves already scaled to whole units. */
export function soroswapPoolView(pair: string, counter: string, tokenReserve: number, counterReserve: number): AmmPoolView {
  return {
    id: `soroswap:${pair}`,
    protocol: 'soroswap',
    feeBp: SOROSWAP_FEE_BP,
    counter,
    tokenReserve,
    counterReserve,
    spotPrice: tokenReserve > 0 ? counterReserve / tokenReserve : null,
    totalShares: null,
    trustlines: null,
  };
}

/**
 * An Aquarius constant-product pool seen from the token's side. Its fee is the
 * pool's own `get_fee_fraction()` (10, 30 or 100 bps seen live), taken from the
 * input like Soroswap's: `estimate_swap` on the mainnet USTRY/USDC pool matched
 * `y·a·(1−f) / (x + a·(1−f))` exactly (2026-12-05).
 */
export function aquariusPoolView(pool: string, counter: string, tokenReserve: number, counterReserve: number, feeBp: number): AmmPoolView {
  return {
    id: `aquarius:${pool}`,
    protocol: 'aquarius',
    feeBp,
    counter,
    tokenReserve,
    counterReserve,
    spotPrice: tokenReserve > 0 ? counterReserve / tokenReserve : null,
    totalShares: null,
    trustlines: null,
  };
}

export interface AmmDepth {
  bandPct: number;
  tokenAmount: number;
  counterAmount: number;
}

/**
 * Constant-product depth. By default the fee is ignored: the card's depth bands answer
 * "how much does the price move", a price-impact measure, and slightly understate what an
 * actual trade costs (the ask side counter paid, the bid side tokens sold). The risk engine
 * prices real pushes from the raw reserves with the fee included (risk-engine market.ts
 * `pushUpCost` / `pushDownCost`); `includeFee: true` gives the same numbers here, charged
 * on the input side like the pool does (counter for `up`, tokens for `down`), so the two
 * can be compared (tested in risk-engine market.test.ts).
 * With x·y = k and spot p = y/x, moving the spot to p' needs x' = sqrt(k/p').
 *
 * - `down`: tokens sold to push the price down by `bandPct`, and counter received.
 *   x' = x / sqrt(1 − b), counter out = y · (1 − sqrt(1 − b)).
 * - `up`: counter paid to push the price up by `bandPct`, and tokens bought.
 *   x' = x / sqrt(1 + b), counter in = y · (sqrt(1 + b) − 1).
 */
export function ammDepth(pool: AmmPoolView, bandPct: number, side: 'down' | 'up', opts: { includeFee?: boolean } = {}): AmmDepth {
  if (!Number.isFinite(bandPct) || bandPct < 0) throw new RangeError(`ammDepth: bandPct must be a finite non-negative number, got ${bandPct}`);
  const x = pool.tokenReserve;
  const y = pool.counterReserve;
  const b = bandPct / 100;
  const keep = opts.includeFee ? 1 - pool.feeBp / 10_000 : 1;
  if (x <= 0 || y <= 0) return { bandPct, tokenAmount: 0, counterAmount: 0 };
  if (side === 'down') {
    if (b >= 1) return { bandPct, tokenAmount: Number.POSITIVE_INFINITY, counterAmount: y };
    const s = Math.sqrt(1 - b);
    return { bandPct, tokenAmount: (x * (1 / s - 1)) / keep, counterAmount: y * (1 - s) };
  }
  const s = Math.sqrt(1 + b);
  return { bandPct, tokenAmount: x * (1 - 1 / s), counterAmount: (y * (s - 1)) / keep };
}
