/**
 * Market model built from a risk card: every venue (SDEX pair or classic AMM)
 * with a USD-priced quote, in USD per token.
 *
 * - Liquidation: a liquidator can route across all venues, so bids are merged
 *   into one ladder.
 * - Manipulation: the oracle may read any single venue, so the cost to move
 *   the price is computed per venue and the cheapest venue is the lower bound.
 *   On SDEX, once the asks below a target are gone, trades at the target can
 *   be printed between the attacker's own offers for no real cost.
 */
import type { RiskCard } from '@aegisfi/analyzer';

/** One price level: price in USD per token, amount in tokens. */
export interface UsdLevel {
  price: number;
  amount: number;
}

export interface AmmReserves {
  tokenReserve: number;
  counterReserve: number;
  counterUsd: number;
  feeBp: number;
}

export interface Venue {
  /** `sdex:<quote>` or `amm:<pool id>`. */
  id: string;
  kind: 'sdex' | 'amm';
  quote: string;
  quoteUsd: number;
  bestBidUsd: number | null;
  bestAskUsd: number | null;
  /** SDEX only, best first. */
  bids: UsdLevel[];
  asks: UsdLevel[];
  /** True if Horizon returned the maximum number of levels (deeper levels may exist). */
  truncated: boolean;
  amm: (AmmReserves & { spotUsd: number }) | null;
}

export function buildVenues(card: RiskCard): Venue[] {
  const venues: Venue[] = [];
  for (const p of card.markets.pairs) {
    const u = p.quoteUsd;
    if (u === null || !(u > 0)) continue;
    const bids = p.levels.bids.map((l) => ({ price: l.price * u, amount: l.amount }));
    const asks = p.levels.asks.map((l) => ({ price: l.price * u, amount: l.amount }));
    venues.push({
      id: `sdex:${p.quote}`,
      kind: 'sdex',
      quote: p.quote,
      quoteUsd: u,
      bestBidUsd: bids[0]?.price ?? null,
      bestAskUsd: asks[0]?.price ?? null,
      bids,
      asks,
      truncated: p.orderBook.bidsTruncated || p.orderBook.asksTruncated,
      amm: null,
    });
  }
  for (const pool of card.markets.amm.pools) {
    const u = pool.counterUsd;
    if (u === null || !(u > 0) || !(pool.tokenReserve > 0) || !(pool.counterReserve > 0)) continue;
    const spotUsd = (pool.counterReserve / pool.tokenReserve) * u;
    venues.push({
      id: `amm:${pool.id}`,
      kind: 'amm',
      quote: pool.counter,
      quoteUsd: u,
      bestBidUsd: spotUsd,
      bestAskUsd: spotUsd,
      bids: [],
      asks: [],
      truncated: false,
      amm: { tokenReserve: pool.tokenReserve, counterReserve: pool.counterReserve, counterUsd: u, feeBp: pool.feeBp, spotUsd },
    });
  }
  return venues;
}

/**
 * A constant-product pool's sell side as levels, from spot down to
 * spot × (1 − maxMove) in steps of `step`. Selling to move the spot from p to
 * p' < p takes x(√(s/p') − √(s/p)) tokens and pays y(√(p/s) − √(p'/s)); the
 * fee is charged on the tokens put in.
 */
export function ammBidLevels(amm: AmmReserves, step: number, maxMove: number): UsdLevel[] {
  const { tokenReserve: x, counterReserve: y, counterUsd: u } = amm;
  const fee = amm.feeBp / 10_000;
  const levels: UsdLevel[] = [];
  const floorRatio = 1 - maxMove;
  let ratio = 1; // p / s
  while (ratio > floorRatio + 1e-12) {
    const next = Math.max(floorRatio, ratio * (1 - step));
    const tokensNoFee = x * (1 / Math.sqrt(next) - 1 / Math.sqrt(ratio));
    const counterOut = y * (Math.sqrt(ratio) - Math.sqrt(next));
    const tokensIn = tokensNoFee / (1 - fee);
    if (tokensIn > 0) levels.push({ price: (counterOut * u) / tokensIn, amount: tokensIn });
    ratio = next;
  }
  return levels;
}

/** All bids across venues, best (highest USD price) first. */
export function liquidationLadder(venues: Venue[], numerics: { ammPriceStep: number; ammMaxMove: number }): UsdLevel[] {
  const levels: UsdLevel[] = [];
  for (const v of venues) {
    if (v.amm) levels.push(...ammBidLevels(v.amm, numerics.ammPriceStep, numerics.ammMaxMove));
    else levels.push(...v.bids);
  }
  return levels.filter((l) => l.amount > 0 && l.price > 0).sort((a, b) => b.price - a.price);
}

export interface SellResult {
  requested: number;
  sold: number;
  unsold: number;
  proceedsUsd: number;
  worstPriceUsd: number | null;
}

/** Sell `amount` tokens down a ladder (best first). */
export function sellIntoLadder(ladder: UsdLevel[], amount: number): SellResult {
  let remaining = amount;
  let proceeds = 0;
  let worst: number | null = null;
  for (const l of ladder) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, l.amount);
    proceeds += take * l.price;
    remaining -= take;
    worst = l.price;
  }
  const unsold = Math.max(0, remaining);
  return { requested: amount, sold: amount - unsold, unsold, proceedsUsd: proceeds, worstPriceUsd: worst };
}

/**
 * Average loss selling `amount` against `refPrice`: 1 − proceeds / (amount × ref).
 * Tokens the ladder cannot absorb count as sold for nothing.
 */
export function averageSlippage(ladder: UsdLevel[], amount: number, refPrice: number): number {
  if (!(amount > 0)) return 0;
  const r = sellIntoLadder(ladder, amount);
  return Math.max(0, 1 - r.proceedsUsd / (amount * refPrice));
}

/**
 * Largest amount whose average slippage against `refPrice` stays ≤ `maxSlippage`
 * (exact, level by level). Past the end of the ladder tokens fetch nothing.
 */
export function maxSellWithinSlippage(ladder: UsdLevel[], refPrice: number, maxSlippage: number): number {
  const floor = refPrice * (1 - maxSlippage);
  let sold = 0;
  let proceeds = 0;
  for (const l of ladder) {
    if (l.price >= floor) {
      sold += l.amount;
      proceeds += l.amount * l.price;
      continue;
    }
    // Selling t more at l.price keeps (proceeds + t·q) / (sold + t) ≥ floor while t ≤ (proceeds − floor·sold) / (floor − q).
    const t = (proceeds - floor * sold) / (floor - l.price);
    if (t < l.amount) return sold + Math.max(0, t);
    sold += l.amount;
    proceeds += l.amount * l.price;
  }
  return floor > 0 ? sold + Math.max(0, (proceeds - floor * sold) / floor) : Number.POSITIVE_INFINITY;
}

export interface PushCost {
  venue: string;
  targetUsd: number;
  /** USD paid (pushing up) or received (pushing down) while clearing the venue to the target. */
  grossUsd: number;
  /** Tokens bought (up) or sold (down). */
  tokens: number;
  /** Economic cost: overpayment against the fair price (up) or shortfall (down). Can be < 0. */
  netUsd: number;
  /** Nothing stands between the venue's price and the target: it can be printed for free. */
  free: boolean;
  /** The book was truncated before the target: the real cost may be higher. */
  lowerBound: boolean;
}

/**
 * Cost to make `venue` trade at `targetUsd` or higher. On an AMM the fee is
 * charged on the counter put in (audit fix: it used to be ignored).
 */
export function pushUpCost(venue: Venue, targetUsd: number, fairUsd: number): PushCost {
  let gross = 0;
  let tokens = 0;
  let lowerBound = false;
  if (venue.amm) {
    const { tokenReserve: x, counterReserve: y, counterUsd: u, spotUsd: s, feeBp } = venue.amm;
    if (s < targetUsd) {
      gross = (y * (Math.sqrt(targetUsd / s) - 1) * u) / (1 - feeBp / 10_000);
      tokens = x * (1 - Math.sqrt(s / targetUsd));
    }
  } else {
    for (const l of venue.asks) {
      if (l.price >= targetUsd) break;
      gross += l.amount * l.price;
      tokens += l.amount;
    }
    const last = venue.asks[venue.asks.length - 1];
    lowerBound = venue.truncated && last !== undefined && last.price < targetUsd;
  }
  return { venue: venue.id, targetUsd, grossUsd: gross, tokens, netUsd: gross - tokens * fairUsd, free: tokens === 0, lowerBound };
}

/** Cost to make `venue` trade at `targetUsd` or lower. */
export function pushDownCost(venue: Venue, targetUsd: number, fairUsd: number): PushCost {
  let proceeds = 0;
  let tokens = 0;
  let lowerBound = false;
  if (venue.amm) {
    const { tokenReserve: x, counterReserve: y, counterUsd: u, spotUsd: s, feeBp } = venue.amm;
    if (s > targetUsd && targetUsd > 0) {
      // The fee is charged on the tokens put in.
      tokens = (x * (Math.sqrt(s / targetUsd) - 1)) / (1 - feeBp / 10_000);
      proceeds = y * (1 - Math.sqrt(targetUsd / s)) * u;
    }
  } else {
    for (const l of venue.bids) {
      if (l.price <= targetUsd) break;
      proceeds += l.amount * l.price;
      tokens += l.amount;
    }
    const last = venue.bids[venue.bids.length - 1];
    lowerBound = venue.truncated && last !== undefined && last.price > targetUsd;
  }
  return { venue: venue.id, targetUsd, grossUsd: proceeds, tokens, netUsd: tokens * fairUsd - proceeds, free: tokens === 0, lowerBound };
}

export interface CostSummary {
  targetUsd: number;
  perVenue: PushCost[];
  /** Lowest net cost (ties: lowest gross). Null if there are no venues. */
  cheapest: PushCost | null;
  /** Moving every venue at once. */
  allVenues: { grossUsd: number; netUsd: number; tokens: number };
}

export function summarizeCosts(perVenue: PushCost[], targetUsd: number): CostSummary {
  const sorted = [...perVenue].sort((a, b) => Math.max(0, a.netUsd) - Math.max(0, b.netUsd) || a.grossUsd - b.grossUsd);
  return {
    targetUsd,
    perVenue,
    cheapest: sorted[0] ?? null,
    allVenues: {
      grossUsd: perVenue.reduce((s, c) => s + c.grossUsd, 0),
      netUsd: perVenue.reduce((s, c) => s + c.netUsd, 0),
      tokens: perVenue.reduce((s, c) => s + c.tokens, 0),
    },
  };
}

export function costToPushUp(venues: Venue[], targetUsd: number, fairUsd: number): CostSummary {
  return summarizeCosts(venues.map((v) => pushUpCost(v, targetUsd, fairUsd)), targetUsd);
}

export function costToPushDown(venues: Venue[], targetUsd: number, fairUsd: number): CostSummary {
  return summarizeCosts(venues.map((v) => pushDownCost(v, targetUsd, fairUsd)), targetUsd);
}
