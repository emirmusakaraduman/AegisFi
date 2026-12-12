import type { HorizonOrderBook } from './horizon.ts';

/** One price level in a normalized book: price in counter per base, amount in BASE units. */
export interface Level {
  price: number;
  amount: number;
}

export interface NormalizedBook {
  /** Sorted best (highest) first. */
  bids: Level[];
  /** Sorted best (lowest) first. */
  asks: Level[];
  /** True when Horizon returned `limit` levels, so deeper levels may exist. */
  bidsTruncated: boolean;
  asksTruncated: boolean;
}

export interface DepthBand {
  bandPct: number;
  /** Token amount available inside the band. */
  baseAmount: number;
  /** Counter amount: received when selling (bids) or paid when buying (asks). */
  quoteAmount: number;
  /** True if the book was truncated before the band edge: the real depth may be larger. */
  lowerBound: boolean;
}

export interface OrderBookSummary {
  bestBid: number | null;
  bestAsk: number | null;
  mid: number | null;
  spreadPct: number | null;
  /** Price the bands are measured from: mid, or the only side's best price. */
  referencePrice: number | null;
  bidLevels: number;
  askLevels: number;
  bidsTruncated: boolean;
  asksTruncated: boolean;
  totalBidBase: number;
  totalBidQuote: number;
  totalAskBase: number;
  totalAskQuote: number;
  /** Selling into bids down to reference × (1 − band). */
  bidDepth: DepthBand[];
  /** Buying asks up to reference × (1 + band): the cost of pushing the price up. */
  askDepth: DepthBand[];
}

/** A level is usable only if price and amount are finite and positive (Horizon strings can be malformed). */
function isUsableLevel(l: Level): boolean {
  return Number.isFinite(l.price) && Number.isFinite(l.amount) && l.price > 0 && l.amount > 0;
}

/**
 * Convert Horizon's order book into base-unit levels.
 * Horizon bid amounts are in the COUNTER asset, so base = amount / price.
 */
export function normalizeOrderBook(book: HorizonOrderBook, limit: number): NormalizedBook {
  const bids = book.bids
    .map((l) => ({ price: Number(l.price), amount: Number(l.amount) / Number(l.price) }))
    .filter(isUsableLevel)
    .sort((a, b) => b.price - a.price);
  const asks = book.asks
    .map((l) => ({ price: Number(l.price), amount: Number(l.amount) }))
    .filter(isUsableLevel)
    .sort((a, b) => a.price - b.price);
  return {
    bids,
    asks,
    bidsTruncated: book.bids.length >= limit,
    asksTruncated: book.asks.length >= limit,
  };
}

function sum(levels: Level[], f: (l: Level) => number): number {
  return levels.reduce((acc, l) => acc + f(l), 0);
}

export function summarizeOrderBook(
  book: NormalizedBook,
  bidBandsPct: number[],
  askBandsPct: number[],
): OrderBookSummary {
  const bestBid = book.bids[0]?.price ?? null;
  const bestAsk = book.asks[0]?.price ?? null;
  const mid = bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null;
  const spreadPct = mid !== null && bestBid !== null && bestAsk !== null ? ((bestAsk - bestBid) / mid) * 100 : null;
  const referencePrice = mid ?? bestBid ?? bestAsk;

  const bidDepth = bidBandsPct.map((bandPct): DepthBand => {
    if (referencePrice === null) return { bandPct, baseAmount: 0, quoteAmount: 0, lowerBound: false };
    const floor = referencePrice * (1 - bandPct / 100);
    const inBand = book.bids.filter((l) => l.price >= floor);
    const lastPrice = book.bids[book.bids.length - 1]?.price;
    return {
      bandPct,
      baseAmount: sum(inBand, (l) => l.amount),
      quoteAmount: sum(inBand, (l) => l.amount * l.price),
      lowerBound: book.bidsTruncated && lastPrice !== undefined && lastPrice >= floor,
    };
  });

  const askDepth = askBandsPct.map((bandPct): DepthBand => {
    if (referencePrice === null) return { bandPct, baseAmount: 0, quoteAmount: 0, lowerBound: false };
    const ceiling = referencePrice * (1 + bandPct / 100);
    const inBand = book.asks.filter((l) => l.price <= ceiling);
    const lastPrice = book.asks[book.asks.length - 1]?.price;
    return {
      bandPct,
      baseAmount: sum(inBand, (l) => l.amount),
      quoteAmount: sum(inBand, (l) => l.amount * l.price),
      lowerBound: book.asksTruncated && lastPrice !== undefined && lastPrice <= ceiling,
    };
  });

  return {
    bestBid,
    bestAsk,
    mid,
    spreadPct,
    referencePrice,
    bidLevels: book.bids.length,
    askLevels: book.asks.length,
    bidsTruncated: book.bidsTruncated,
    asksTruncated: book.asksTruncated,
    totalBidBase: sum(book.bids, (l) => l.amount),
    totalBidQuote: sum(book.bids, (l) => l.amount * l.price),
    totalAskBase: sum(book.asks, (l) => l.amount),
    totalAskQuote: sum(book.asks, (l) => l.amount * l.price),
    bidDepth,
    askDepth,
  };
}

export interface MarketSellResult {
  requestedBase: number;
  filledBase: number;
  receivedQuote: number;
  averagePrice: number | null;
  worstPrice: number | null;
  /** Average fill vs best bid, in percent (positive = worse). */
  slippagePct: number | null;
  fullyFilled: boolean;
}

/** Walk the bids to sell `baseAmount` of the token at market (SDEX only). */
export function simulateMarketSell(bids: Level[], baseAmount: number): MarketSellResult {
  if (!Number.isFinite(baseAmount) || baseAmount < 0) throw new RangeError(`simulateMarketSell: baseAmount must be a finite non-negative number, got ${baseAmount}`);
  let remaining = baseAmount;
  let received = 0;
  let worst: number | null = null;
  for (const level of bids) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, level.amount);
    received += take * level.price;
    remaining -= take;
    worst = level.price;
  }
  const filled = baseAmount - remaining;
  const best = bids[0]?.price ?? null;
  const avg = filled > 0 ? received / filled : null;
  return {
    requestedBase: baseAmount,
    filledBase: filled,
    receivedQuote: received,
    averagePrice: avg,
    worstPrice: worst,
    slippagePct: avg !== null && best !== null ? ((best - avg) / best) * 100 : null,
    fullyFilled: remaining <= 1e-9,
  };
}
