import { describe, expect, it } from 'vitest';
import { ammDepth, soroswapPoolView, type AmmPoolView } from '../src/amm.ts';
import { normalizeOrderBook, simulateMarketSell, summarizeOrderBook } from '../src/orderbook.ts';
import { level } from './fixtures.ts';

const empty = normalizeOrderBook({ bids: [], asks: [] }, 200);

describe('empty and degenerate order books', () => {
  it('summarizes an empty book without NaN and with zero depth', () => {
    const s = summarizeOrderBook(empty, [1, 5], [1, 5]);
    expect(s.bestBid).toBeNull();
    expect(s.bestAsk).toBeNull();
    expect(s.mid).toBeNull();
    expect(s.spreadPct).toBeNull();
    expect(s.referencePrice).toBeNull();
    for (const d of [...s.bidDepth, ...s.askDepth]) expect(d).toEqual({ bandPct: d.bandPct, baseAmount: 0, quoteAmount: 0, lowerBound: false });
    expect(s.totalBidBase).toBe(0);
    expect(s.totalAskQuote).toBe(0);
  });

  it('drops malformed levels (NaN, Infinity, zero, negative) instead of poisoning sums', () => {
    const n = normalizeOrderBook(
      {
        bids: [level('abc', '10'), level('1.0', 'Infinity'), level('-1', '5'), level('1.0', '0'), level('2.0', '20.0')],
        asks: [level('NaN', '1'), level('Infinity', '1'), level('3.0', '7.0')],
      },
      200,
    );
    expect(n.bids).toEqual([{ price: 2, amount: 10 }]);
    expect(n.asks).toEqual([{ price: 3, amount: 7 }]);
  });

  it('uses the only side as reference when the other is empty', () => {
    const s = summarizeOrderBook(normalizeOrderBook({ bids: [], asks: [level('2.0', '10.0')] }, 200), [10], [10]);
    expect(s.referencePrice).toBe(2);
    expect(s.askDepth[0]!.baseAmount).toBe(10);
    expect(s.bidDepth[0]!.baseAmount).toBe(0);
  });

  it('keeps a crossed book finite (negative spread is reported, not hidden)', () => {
    const s = summarizeOrderBook(normalizeOrderBook({ bids: [level('1.1', '110.0')], asks: [level('1.0', '10.0')] }, 200), [1], [1]);
    expect(s.spreadPct).toBeLessThan(0);
    expect(Number.isFinite(s.mid!)).toBe(true);
  });
});

describe('simulateMarketSell edges', () => {
  it('fills nothing into an empty book', () => {
    const r = simulateMarketSell([], 100);
    expect(r).toMatchObject({ filledBase: 0, receivedQuote: 0, averagePrice: null, worstPrice: null, slippagePct: null, fullyFilled: false });
  });

  it('a zero sale is trivially filled', () => {
    expect(simulateMarketSell([{ price: 1, amount: 5 }], 0).fullyFilled).toBe(true);
  });

  it('reports partial fills and conserves value', () => {
    const r = simulateMarketSell(
      [
        { price: 2, amount: 10 },
        { price: 1, amount: 10 },
      ],
      30,
    );
    expect(r.filledBase).toBe(20);
    expect(r.receivedQuote).toBe(30);
    expect(r.fullyFilled).toBe(false);
    expect(r.worstPrice).toBe(1);
  });

  it('average price never exceeds the best bid, slippage never negative (property)', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let i = 0; i < 200; i++) {
      const bids = Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => ({ price: 0.1 + rnd() * 5, amount: 1 + rnd() * 1000 })).sort((a, b) => b.price - a.price);
      const r = simulateMarketSell(bids, rnd() * 5000);
      if (r.averagePrice !== null) {
        expect(r.averagePrice).toBeLessThanOrEqual(bids[0]!.price + 1e-9);
        expect(r.slippagePct!).toBeGreaterThanOrEqual(-1e-9);
      }
    }
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])('rejects a bad amount %s with a clear error', (bad) => {
    expect(() => simulateMarketSell([{ price: 1, amount: 1 }], bad)).toThrow(/simulateMarketSell: baseAmount/);
  });
});

describe('thin and degenerate AMMs', () => {
  const thin: AmmPoolView = soroswapPoolView('C1', 'USDC', 0.22, 0.24);

  it('thin pool: moving the price 10% needs a proportionally tiny amount', () => {
    const d = ammDepth(thin, 10, 'down');
    expect(d.tokenAmount).toBeLessThan(0.05);
    expect(d.counterAmount).toBeLessThan(0.03);
  });

  it('empty reserves give zero depth, not NaN', () => {
    expect(ammDepth({ ...thin, tokenReserve: 0 }, 5, 'up')).toEqual({ bandPct: 5, tokenAmount: 0, counterAmount: 0 });
    expect(ammDepth({ ...thin, counterReserve: 0 }, 5, 'down')).toEqual({ bandPct: 5, tokenAmount: 0, counterAmount: 0 });
  });

  it('a zero-token pool has no spot price', () => {
    expect(soroswapPoolView('C2', 'USDC', 0, 5).spotPrice).toBeNull();
  });

  it('pushing down 100% or more needs unbounded tokens and drains the counter side', () => {
    const d = ammDepth(thin, 100, 'down');
    expect(d.tokenAmount).toBe(Number.POSITIVE_INFINITY);
    expect(d.counterAmount).toBe(thin.counterReserve);
  });

  it('depth is monotone in the band and satisfies x*y = k (property)', () => {
    let prev = 0;
    for (const b of [0, 1, 2, 5, 10, 25, 50, 90]) {
      const d = ammDepth(thin, b, 'down');
      expect(d.tokenAmount).toBeGreaterThanOrEqual(prev);
      prev = d.tokenAmount;
      const x2 = thin.tokenReserve + d.tokenAmount;
      const y2 = thin.counterReserve - d.counterAmount;
      expect(x2 * y2).toBeCloseTo(thin.tokenReserve * thin.counterReserve, 9);
    }
  });

  it.each([-5, Number.NaN])('rejects band %s', (bad) => {
    expect(() => ammDepth(thin, bad, 'up')).toThrow(/ammDepth: bandPct/);
  });
});
