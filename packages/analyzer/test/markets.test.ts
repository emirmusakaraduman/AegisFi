import { describe, expect, it } from 'vitest';
import { ammDepth, poolView } from '../src/amm.ts';
import { normalizeOrderBook, simulateMarketSell, summarizeOrderBook } from '../src/orderbook.ts';
import { chiSquareQuantile, estimateVolatility, excessKurtosis, normalQuantile } from '../src/volatility.ts';
import { hourlyBars, summarizeVolume, type HourlyBar } from '../src/volume.ts';
import { NOW_MS, HOUR_MS, USDC, USTRY, bucket, level, pool } from './fixtures.ts';

// Horizon order book for selling USTRY / buying USDC. Bid amounts are in USDC (the counter).
const book = {
  bids: [level('1.0000000', '50000.0000000'), level('1.0800000', '10800.0000000'), level('0.5000000', '0.0000000')],
  asks: [level('1.2000000', '1000.0000000'), level('1.0900000', '5000.0000000')],
};

describe('normalizeOrderBook', () => {
  it('converts bid amounts from counter to base units and sorts best first', () => {
    const n = normalizeOrderBook(book, 200);
    expect(n.bids).toEqual([
      { price: 1.08, amount: 10000 },
      { price: 1, amount: 50000 },
    ]);
    expect(n.asks).toEqual([
      { price: 1.09, amount: 5000 },
      { price: 1.2, amount: 1000 },
    ]);
    expect(n.bidsTruncated).toBe(false);
    expect(n.asksTruncated).toBe(false);
  });

  it('flags a side as truncated when Horizon returned `limit` levels', () => {
    const n = normalizeOrderBook(book, 2);
    expect(n.bidsTruncated).toBe(true);
    expect(n.asksTruncated).toBe(true);
  });
});

describe('summarizeOrderBook', () => {
  it('computes mid, spread and depth per band', () => {
    const s = summarizeOrderBook(normalizeOrderBook(book, 200), [1, 10], [1, 100]);
    expect(s.bestBid).toBe(1.08);
    expect(s.bestAsk).toBe(1.09);
    expect(s.mid).toBeCloseTo(1.085, 12);
    expect(s.spreadPct).toBeCloseTo((0.01 / 1.085) * 100, 10);
    expect(s.referencePrice).toBeCloseTo(1.085, 12);
    // 1% below 1.085 is 1.07415: only the 1.08 bid.
    expect(s.bidDepth[0]).toMatchObject({ bandPct: 1, baseAmount: 10000, lowerBound: false });
    expect(s.bidDepth[0]!.quoteAmount).toBeCloseTo(10800, 6);
    // 10% below is 0.9765: both bids.
    expect(s.bidDepth[1]!.baseAmount).toBe(60000);
    expect(s.bidDepth[1]!.quoteAmount).toBeCloseTo(60800, 6);
    // 1% above is 1.09585: only the 1.09 ask. 100% above (2x): both.
    expect(s.askDepth[0]!.baseAmount).toBe(5000);
    expect(s.askDepth[0]!.quoteAmount).toBeCloseTo(5450, 6);
    expect(s.askDepth[1]!.baseAmount).toBe(6000);
    expect(s.askDepth[1]!.quoteAmount).toBeCloseTo(6650, 6);
    expect(s.totalBidBase).toBe(60000);
    expect(s.totalAskQuote).toBeCloseTo(6650, 6);
  });

  it('marks a band as a lower bound only if a truncated book ends inside it', () => {
    const s = summarizeOrderBook(normalizeOrderBook(book, 2), [1, 10], [1, 100]);
    // The last bid (1.00) is above the 10% floor (0.9765): deeper bids may be missing.
    expect(s.bidDepth.map((b) => b.lowerBound)).toEqual([false, true]);
    expect(s.askDepth.map((b) => b.lowerBound)).toEqual([false, true]);
  });

  it('measures from the best price of the only side when the book is one-sided', () => {
    const s = summarizeOrderBook(normalizeOrderBook({ bids: [level('2.5000000', '250.0000000')], asks: [] }, 200), [5], [5]);
    expect(s.mid).toBeNull();
    expect(s.spreadPct).toBeNull();
    expect(s.referencePrice).toBe(2.5);
    expect(s.bidDepth[0]).toMatchObject({ baseAmount: 100, quoteAmount: 250 });
    expect(s.askDepth[0]).toMatchObject({ baseAmount: 0, quoteAmount: 0 });
  });

  it('handles an empty book', () => {
    const s = summarizeOrderBook(normalizeOrderBook({ bids: [], asks: [] }, 200), [5], [5]);
    expect(s).toMatchObject({ bestBid: null, bestAsk: null, mid: null, referencePrice: null, totalBidBase: 0 });
    expect(s.bidDepth).toEqual([{ bandPct: 5, baseAmount: 0, quoteAmount: 0, lowerBound: false }]);
  });
});

describe('simulateMarketSell', () => {
  const bids = normalizeOrderBook(book, 200).bids;

  it('walks the bids and reports average price and slippage', () => {
    const r = simulateMarketSell(bids, 20000);
    expect(r.fullyFilled).toBe(true);
    expect(r.receivedQuote).toBeCloseTo(20800, 6);
    expect(r.averagePrice).toBeCloseTo(1.04, 10);
    expect(r.worstPrice).toBe(1);
    expect(r.slippagePct).toBeCloseTo(((1.08 - 1.04) / 1.08) * 100, 8);
  });

  it('reports a partial fill when the book is too thin', () => {
    const r = simulateMarketSell(bids, 70000);
    expect(r.fullyFilled).toBe(false);
    expect(r.filledBase).toBe(60000);
    expect(r.receivedQuote).toBeCloseTo(60800, 6);
  });
});

describe('classic AMM depth', () => {
  const view = poolView(pool(1, [[USTRY, '1000.0000000'], [USDC, '1085.0000000']]), USTRY)!;

  it('projects a pool onto the token', () => {
    expect(view).toMatchObject({ counter: USDC, tokenReserve: 1000, counterReserve: 1085, spotPrice: 1.085, feeBp: 30 });
    expect(poolView(pool(2, [['native', '1'], [USDC, '1']]), USTRY)).toBeNull();
  });

  it('down: selling the returned token amount moves the spot price down by the band (x·y constant)', () => {
    const d = ammDepth(view, 5, 'down');
    const x = 1000 + d.tokenAmount;
    const y = 1085 - d.counterAmount;
    expect(x * y).toBeCloseTo(1000 * 1085, 6);
    expect(y / x).toBeCloseTo(1.085 * 0.95, 10);
    expect(d.counterAmount).toBeCloseTo(1085 * (1 - Math.sqrt(0.95)), 10);
  });

  it('up: paying the returned counter amount moves the spot price up by the band', () => {
    const d = ammDepth(view, 100, 'up');
    const x = 1000 - d.tokenAmount;
    const y = 1085 + d.counterAmount;
    expect(x * y).toBeCloseTo(1000 * 1085, 6);
    expect(y / x).toBeCloseTo(2.17, 10);
  });

  it('handles a 100% drop and empty pools', () => {
    expect(ammDepth(view, 100, 'down')).toEqual({ bandPct: 100, tokenAmount: Number.POSITIVE_INFINITY, counterAmount: 1085 });
    expect(ammDepth({ ...view, tokenReserve: 0 }, 5, 'up')).toEqual({ bandPct: 5, tokenAmount: 0, counterAmount: 0 });
  });
});

describe('summarizeVolume', () => {
  it('sums trade aggregation buckets (string or number int64 fields)', () => {
    const v = summarizeVolume([
      bucket(3, 3, '100.0000000', '108.0000000'),
      { ...bucket(1, 2, '50.0000000', '54.0000000'), timestamp: NOW_MS - HOUR_MS, trade_count: 2 },
    ]);
    expect(v).toEqual({
      activeBuckets: 2,
      tradeCount: 5,
      baseVolume: 150,
      counterVolume: 162,
      firstBucketMs: NOW_MS - 3 * HOUR_MS,
      lastBucketMs: NOW_MS - HOUR_MS,
    });
  });

  it('returns zeros and null bucket times when nothing traded', () => {
    expect(summarizeVolume([])).toEqual({
      activeBuckets: 0,
      tradeCount: 0,
      baseVolume: 0,
      counterVolume: 0,
      firstBucketMs: null,
      lastBucketMs: null,
    });
  });
});

describe('hourlyBars', () => {
  it('parses buckets oldest first and drops buckets without a price', () => {
    const bars = hourlyBars([
      bucket(1, 2, '50.0000000', '54.0000000'),
      bucket(3, 3, '100.0000000', '108.0000000'),
      { ...bucket(2, 1, '1.0000000', '1.0000000'), avg: '0.0000000' },
    ]);
    expect(bars).toEqual([
      { t: NOW_MS - 3 * HOUR_MS, avg: 1.08, close: 1.08, baseVolume: 100, tradeCount: 3 },
      { t: NOW_MS - HOUR_MS, avg: 1.08, close: 1.08, baseVolume: 50, tradeCount: 2 },
    ]);
  });
});

describe('estimateVolatility', () => {
  const bar = (hour: number, avg: number): HourlyBar => ({ t: hour * HOUR_MS, avg, close: avg, baseVolume: 1, tradeCount: 1 });

  it('is zero for a flat price', () => {
    const v = estimateVolatility(USDC, [0, 1, 2, 3].map((h) => bar(h, 1.08)), 3);
    expect(v).toMatchObject({ quote: USDC, buckets: 4, returns: 3, hoursCovered: 3, hourlyStdDevPct: 0, dailyStdDevPct: 0 });
  });

  it('uses Σ r² / hours and scales by √24', () => {
    // Alternating ±1% moves every hour: r = ±ln(1.01), hourly σ = ln(1.01).
    const prices = [1, 1.01, 1, 1.01, 1];
    const v = estimateVolatility(USDC, prices.map((p, h) => bar(h, p)), 4)!;
    expect(v.hourlyStdDevPct).toBeCloseTo(Math.log(1.01) * 100, 10);
    expect(v.dailyStdDevPct).toBeCloseTo(Math.log(1.01) * Math.sqrt(24) * 100, 10);
  });

  it('spreads a return over the gap between buckets', () => {
    // One 2% move across a 4-hour gap: variance per hour = r² / 4.
    const v = estimateVolatility(USDC, [bar(0, 1), bar(4, 1.02)], 1)!;
    expect(v.hoursCovered).toBe(4);
    expect(v.hourlyStdDevPct).toBeCloseTo((Math.abs(Math.log(1.02)) / 2) * 100, 10);
  });

  it('sorts its input and returns null below the minimum number of returns', () => {
    expect(estimateVolatility(USDC, [bar(2, 1), bar(0, 1), bar(1, 1)], 2)).toMatchObject({ returns: 2, hoursCovered: 2 });
    expect(estimateVolatility(USDC, [bar(0, 1), bar(1, 1)], 2)).toBeNull();
    expect(estimateVolatility(USDC, [], 0)).toBeNull();
  });

  it('reports a 95% upper bound that tightens with more returns', () => {
    const prices = (n: number) => Array.from({ length: n + 1 }, (_, h) => (h % 2 === 0 ? 1 : 1.01));
    const thin = estimateVolatility(USDC, prices(24).map((p, h) => bar(h, p)), 1)!;
    const thick = estimateVolatility(USDC, prices(400).map((p, h) => bar(h, p)), 1)!;
    expect(thin.upperConfidence).toBe(0.95);
    // σ_up = σ √(n / χ²_0.05(n)): n = 24 → χ² ≈ 13.85, factor ≈ 1.317.
    expect(thin.dailyStdDevUpperPct / thin.dailyStdDevPct).toBeCloseTo(Math.sqrt(24 / chiSquareQuantile(0.05, 24)), 12);
    expect(thin.dailyStdDevUpperPct / thin.dailyStdDevPct).toBeCloseTo(1.317, 2);
    expect(thick.dailyStdDevUpperPct / thick.dailyStdDevPct).toBeLessThan(1.09);
    expect(thick.dailyStdDevUpperPct).toBeGreaterThan(thick.dailyStdDevPct);
  });

  it('measures fat tails and how many hours traded', () => {
    // 20 quiet hours of ±0.1% and one 5% jump: heavy tails.
    const prices = [1];
    for (let h = 1; h <= 20; h++) prices.push(prices[h - 1]! * (h % 2 === 0 ? 1.001 : 1 / 1.001));
    prices.push(prices[20]! * 1.05);
    const v = estimateVolatility(USDC, prices.map((p, h) => bar(h, p)), 1)!;
    expect(v.excessKurtosis!).toBeGreaterThan(10);
    expect(v.tradedHourShare).toBe(1);
    // Alternating moves have kurtosis 1 → excess −2; a gap lowers the traded share.
    const flat = estimateVolatility(USDC, [0, 1, 2, 3, 4, 5, 6, 7, 8, 12].map((h, i) => bar(h, i % 2 ? 1.01 : 1)), 1)!;
    expect(flat.tradedHourShare).toBeCloseTo(9 / 12, 12);
    expect(estimateVolatility(USDC, [bar(0, 1), bar(1, 1.01), bar(2, 1)], 1)!.excessKurtosis).toBeNull();
  });
});

describe('quantile helpers', () => {
  it('match tables', () => {
    expect(normalQuantile(0.99)).toBeCloseTo(2.326348, 5);
    expect(normalQuantile(0.05)).toBeCloseTo(-1.644854, 5);
    expect(normalQuantile(0.001)).toBeCloseTo(-3.090232, 5);
    expect(normalQuantile(0.5)).toBeCloseTo(0, 12);
    expect(() => normalQuantile(1)).toThrow(RangeError);
    // χ²_0.05: df 24 → 13.848, df 162 → 133.6 (tables), Wilson–Hilferty within 0.5%.
    expect(chiSquareQuantile(0.05, 24) / 13.848).toBeCloseTo(1, 2);
    expect(chiSquareQuantile(0.05, 100) / 77.929).toBeCloseTo(1, 3);
  });

  it('kurtosis of a normal-like and a flat sample', () => {
    expect(excessKurtosis([1, -1, 1, -1, 1, -1, 1, -1])).toBeCloseTo(-2, 12);
    expect(excessKurtosis([0, 0, 0, 0, 0, 0, 0, 0])).toBeNull();
    expect(excessKurtosis([1, 2, 3])).toBeNull();
  });
});
