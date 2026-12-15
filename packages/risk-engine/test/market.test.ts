import { ammDepth, type AmmPoolView } from '@aegisfi/analyzer';
import { describe, expect, it } from 'vitest';
import {
  ammBidLevels,
  averageSlippage,
  buildVenues,
  costToPushUp,
  liquidationLadder,
  maxSellWithinSlippage,
  pushDownCost,
  pushUpCost,
  sellIntoLadder,
  type Venue,
} from '../src/market.ts';
import { ceilToStep, floorSignificant, floorToStep, toBlendRatio, toFixedPoint } from '../src/units.ts';
import { makeCard } from './fixtures.ts';

describe('units', () => {
  it('rounds to steps without float noise', () => {
    expect(floorToStep(0.83, 0.01)).toBe(0.83);
    expect(floorToStep(0.8299999, 0.01)).toBe(0.82);
    expect(floorToStep(0.81240133, 0.01)).toBe(0.81);
    expect(ceilToStep(333.7, 25)).toBe(350);
    expect(ceilToStep(0.2230331, 0.05)).toBe(0.25);
    expect(ceilToStep(0.25, 0.05)).toBe(0.25);
  });

  it('rounds down to significant digits', () => {
    expect(floorSignificant(256_769.14, 2)).toBe(250_000);
    expect(floorSignificant(20_842.1, 2)).toBe(20_000);
    expect(floorSignificant(999, 1)).toBe(900);
    expect(floorSignificant(0, 2)).toBe(0);
  });

  it('converts to on-chain integers', () => {
    expect(toFixedPoint(1.0798, 14)).toBe('107980000000000');
    expect(toFixedPoint(250_000, 7)).toBe('2500000000000');
    // From 1e21 toFixed prints an exponent; the value is scaled exactly instead.
    expect(toFixedPoint(1e21, 7)).toBe('10000000000000000000000000000');
    expect(() => toFixedPoint(Number.NaN, 7)).toThrow(RangeError);
    expect(() => toFixedPoint(-1, 7)).toThrow(RangeError);
    expect(toFixedPoint(200, 14)).toBe('20000000000000000');
    expect(toFixedPoint(1, 0)).toBe('1');
    expect(() => toFixedPoint(-1, 7)).toThrow(RangeError);
    expect(toBlendRatio(0.81)).toBe(8_100_000);
    expect(toBlendRatio(0.000002)).toBe(20);
  });
});

describe('liquidation ladder', () => {
  const ladder = [
    { price: 1.0, amount: 10_000 },
    { price: 0.98, amount: 10_000 },
  ];

  it('sells down the ladder and counts unsold tokens as worth nothing', () => {
    expect(sellIntoLadder(ladder, 15_000)).toMatchObject({ sold: 15_000, unsold: 0, proceedsUsd: 14_900, worstPriceUsd: 0.98 });
    expect(sellIntoLadder(ladder, 25_000)).toMatchObject({ sold: 20_000, unsold: 5_000, proceedsUsd: 19_800 });
    expect(averageSlippage(ladder, 20_000, 1)).toBeCloseTo(0.01, 12);
    expect(averageSlippage(ladder, 25_000, 1)).toBeCloseTo(1 - 19_800 / 25_000, 12);
    expect(averageSlippage(ladder, 0, 1)).toBe(0);
  });

  it('finds the exact largest sale within a slippage limit', () => {
    // 1%: all of level 1, then t at 0.98 with (10,000 + 0.98 t) / (10,000 + t) = 0.99 → t = 10,000.
    expect(maxSellWithinSlippage(ladder, 1, 0.01)).toBeCloseTo(20_000, 6);
    expect(maxSellWithinSlippage(ladder, 1, 0.005)).toBeCloseTo(10_000 + 50 / 0.015, 6);
    // 5%: whole ladder (19,800) plus 800 / 0.95 tokens sold for nothing.
    expect(maxSellWithinSlippage(ladder, 1, 0.05)).toBeCloseTo(20_000 + 800 / 0.95, 6);
    // Best bid already below the limit: nothing.
    expect(maxSellWithinSlippage([{ price: 0.9, amount: 1 }], 1, 0.05)).toBe(0);
    for (const slip of [0.003, 0.01, 0.05]) {
      expect(averageSlippage(ladder, maxSellWithinSlippage(ladder, 1, slip), 1)).toBeCloseTo(slip, 9);
    }
  });

  it('samples a constant-product AMM consistently with the exact curve', () => {
    const amm = { tokenReserve: 1_000, counterReserve: 1_000, counterUsd: 1, feeBp: 0 };
    const levels = ammBidLevels(amm, 0.001, 0.19);
    // Down to 0.81 × spot: x' = x / √0.81 → tokens in = 1000 / 0.9 − 1000; counter out = 1000 × (1 − 0.9).
    const tokens = levels.reduce((s, l) => s + l.amount, 0);
    const proceeds = levels.reduce((s, l) => s + l.amount * l.price, 0);
    expect(tokens).toBeCloseTo(1_000 / 0.9 - 1_000, 6);
    expect(proceeds).toBeCloseTo(100, 6);
    expect(levels[0]!.price).toBeLessThan(1);
    expect(levels.every((l, i) => i === 0 || l.price < levels[i - 1]!.price)).toBe(true);
    // The fee is paid on the tokens put in.
    const withFee = ammBidLevels({ ...amm, feeBp: 30 }, 0.001, 0.19);
    expect(withFee.reduce((s, l) => s + l.amount, 0)).toBeCloseTo(tokens / 0.997, 6);
  });

  it('merges SDEX bids and AMM levels across venues, best first', () => {
    const card = makeCard({ amm: { tokenReserve: 1_000, counterReserve: 1_020, counterUsd: 1 } });
    const ladder2 = liquidationLadder(buildVenues(card), { ammPriceStep: 0.0025, ammMaxMove: 0.99 });
    expect(ladder2[0]!.price).toBeGreaterThan(1); // the AMM spot (1.02) is above the best SDEX bid
    expect(ladder2.every((l, i) => i === 0 || l.price <= ladder2[i - 1]!.price)).toBe(true);
  });
});

describe('push costs', () => {
  const sdex: Venue = {
    id: 'sdex:USDC',
    kind: 'sdex',
    quote: 'USDC',
    quoteUsd: 1,
    bestBidUsd: 1,
    bestAskUsd: 1.01,
    bids: [
      { price: 1, amount: 100 },
      { price: 0.9, amount: 100 },
    ],
    asks: [
      { price: 1.01, amount: 100 },
      { price: 1.2, amount: 100 },
    ],
    truncated: false,
    amm: null,
  };

  it('prices clearing SDEX asks below the target, net of the tokens\' fair value', () => {
    const c = pushUpCost(sdex, 1.1, 1);
    expect(c).toMatchObject({ grossUsd: 101, tokens: 100, free: false, lowerBound: false });
    expect(c.netUsd).toBeCloseTo(1, 12);
    expect(pushUpCost(sdex, 1.005, 1)).toMatchObject({ grossUsd: 0, tokens: 0, free: true });
    expect(pushUpCost({ ...sdex, truncated: true }, 2, 1).lowerBound).toBe(true);
  });

  it('prices pushing down through SDEX bids', () => {
    const c = pushDownCost(sdex, 0.95, 1);
    expect(c).toMatchObject({ grossUsd: 100, tokens: 100, netUsd: 0 });
    expect(pushDownCost(sdex, 0.8, 1).netUsd).toBeCloseTo(10, 12);
  });

  it('uses the exact constant-product cost for AMMs, fee on the input', () => {
    const amm: Venue = { ...sdex, id: 'amm:p', kind: 'amm', bids: [], asks: [], amm: { tokenReserve: 1_000, counterReserve: 1_000, counterUsd: 1, feeBp: 30, spotUsd: 1 } };
    const up = pushUpCost(amm, 1.21, 1);
    expect(up.grossUsd).toBeCloseTo((1_000 * (1.1 - 1)) / 0.997, 9);
    expect(up.tokens).toBeCloseTo(1_000 * (1 - 1 / 1.1), 9);
    const down = pushDownCost(amm, 0.81, 1);
    expect(down.tokens).toBeCloseTo((1_000 * (1 / 0.9 - 1)) / 0.997, 9);
    expect(down.grossUsd).toBeCloseTo(100, 9);
    // Without a fee the classic formulas hold exactly.
    const free = { ...amm, amm: { ...amm.amm!, feeBp: 0 } };
    expect(pushUpCost(free, 1.21, 1).grossUsd).toBeCloseTo(100, 9);
    expect(pushUpCost(amm, 0.9, 1).free).toBe(true);
  });

  it('picks the cheapest venue: an empty pair can be printed at any price for free', () => {
    const card = makeCard({ xlmBook: { bids: [[5, 10]], asks: [[30, 10]] } }); // XLM at $0.10: bids $0.50, asks $3.00
    const costs = costToPushUp(buildVenues(card), 1.5, 1);
    expect(costs.cheapest).toMatchObject({ venue: 'sdex:native', grossUsd: 0, free: true });
    expect(costs.allVenues.grossUsd).toBeCloseTo(5_000 * 1.01 + 5_000 * 1.05, 6);
    expect(costToPushUp(buildVenues(card), 3.5, 1).cheapest!.venue).toBe(`sdex:native`);
  });
});

describe('analyzer ammDepth and the engine push costs agree on the fee', () => {
  const amm = { tokenReserve: 1_000, counterReserve: 1_085, counterUsd: 1, feeBp: 30 };
  const venue: Venue = { id: 'amm:p', kind: 'amm', quote: 'USDC', quoteUsd: 1, bids: [], asks: [], bestBidUsd: null, bestAskUsd: null, truncated: false, amm: { ...amm, spotUsd: 1.085 } };
  const view: AmmPoolView = { id: 'p', protocol: 'classic', counter: 'USDC', tokenReserve: amm.tokenReserve, counterReserve: amm.counterReserve, spotPrice: 1.085, feeBp: amm.feeBp, totalShares: null, trustlines: null };

  it('up: ammDepth(includeFee) counter paid equals pushUpCost gross; the default is the fee-free price impact', () => {
    const d = ammDepth(view, 10, 'up', { includeFee: true });
    const c = pushUpCost(venue, 1.085 * 1.1, 1.085);
    expect(c.grossUsd).toBeCloseTo(d.counterAmount, 9);
    expect(c.tokens).toBeCloseTo(d.tokenAmount, 9);
    expect(ammDepth(view, 10, 'up').counterAmount * (1 / 0.997)).toBeCloseTo(d.counterAmount, 9);
  });

  it('down: ammDepth(includeFee) tokens sold equal pushDownCost tokens; the counter received is unchanged by the fee', () => {
    const d = ammDepth(view, 10, 'down', { includeFee: true });
    const c = pushDownCost(venue, 1.085 * 0.9, 1.085);
    expect(c.tokens).toBeCloseTo(d.tokenAmount, 9);
    expect(c.grossUsd).toBeCloseTo(d.counterAmount, 9);
    expect(ammDepth(view, 10, 'down').counterAmount).toBe(d.counterAmount);
  });
});

describe('toBlendRatio rounds down (safety parameters never round up)', () => {
  it('floors, with float noise tolerance', () => {
    expect(toBlendRatio(0.83)).toBe(8_300_000);
    expect(toBlendRatio(0.1 + 0.2)).toBe(3_000_000); // 0.30000000000000004
    expect(toBlendRatio(0.82999999)).toBe(8_299_999);
    expect(toBlendRatio(0.99999999)).toBe(9_999_999);
    expect(toBlendRatio(1)).toBe(10_000_000);
    expect(toBlendRatio(0.00000019)).toBe(1);
  });
});
