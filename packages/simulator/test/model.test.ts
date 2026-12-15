import { describe, expect, it } from 'vitest';
import type { AssetConfig } from '../src/adapter.ts';
import {
  auctionModifiers,
  backstopCoverage,
  fillAuction,
  healthFactor,
  liquidationQuote,
  usdToOracleUnits,
  liquidationRound,
  oraclePriceUsd,
  oracleWithHistory,
  sellAndConsume,
  shiftLadder,
  sourceUnits,
  syntheticPortfolio,
  totalDebt,
  withoutWindow,
  type PoolParams,
  type Position,
} from '../src/model.ts';

const REF = 105_000_000_000_000n; // 1.05 at 14 decimals
const adapter: AssetConfig = { mode: 'Guarded', refPrice: REF, capBps: 200, hardBandBps: 2000, lowBandBps: 10_000, windowSecs: 0n, maxAgeSecs: 900n, maxRefStepBps: 0, minRefIntervalSecs: 3_600n };
const pool: PoolParams = { cFactor: 0.8, supplyCapTokens: 100_000, poolSizeUsd: 1_000_000, maxUtil: 0.5, refPriceUsd: 1.05, oracleDecimals: 14, adapter, sourceResolutionSecs: 300 };
const windowed: PoolParams = { ...pool, adapter: { ...adapter, lowBandBps: 1000, windowSecs: 3600n } };

describe('syntheticPortfolio', () => {
  const ps = syntheticPortfolio({ positions: 50, minHealthFactor: 1.05, maxHealthFactor: 2, collateralTokensPerPosition: 1000, refPriceUsd: 1.05, cFactor: 0.8 });

  it('spreads 50 health factors evenly over [1.05, 2.0]', () => {
    expect(ps).toHaveLength(50);
    expect(ps[0]!.initialHealthFactor).toBeCloseTo(1.05, 12);
    expect(ps[49]!.initialHealthFactor).toBeCloseTo(2, 12);
    for (const p of ps) expect(healthFactor(p, 1.05, 0.8)).toBeCloseTo(p.initialHealthFactor, 9);
    expect(totalDebt(ps)).toBeCloseTo(ps.reduce((s, p) => s + p.debtUsd, 0), 9);
  });

  it('rejects bad shapes', () => {
    expect(() => syntheticPortfolio({ positions: 1, minHealthFactor: 1.05, maxHealthFactor: 2, collateralTokensPerPosition: 1, refPriceUsd: 1, cFactor: 1 })).toThrow();
    expect(() => syntheticPortfolio({ positions: 5, minHealthFactor: 0.9, maxHealthFactor: 2, collateralTokensPerPosition: 1, refPriceUsd: 1, cFactor: 1 })).toThrow();
    expect(() => syntheticPortfolio({ positions: 5, minHealthFactor: 2, maxHealthFactor: 2, collateralTokensPerPosition: 1, refPriceUsd: 1, cFactor: 1 })).toThrow();
  });
});

describe('oraclePriceUsd', () => {
  it('passes a fresh in-band price and downward moves unchanged', () => {
    expect(oraclePriceUsd('aegis', pool, 1, 0)).toBeCloseTo(1.05, 12);
    expect(oraclePriceUsd('aegis', pool, 0.7, 0)).toBeCloseTo(0.735, 12);
    expect(oraclePriceUsd('aegis', pool, 0.7, 0)).toBe(oraclePriceUsd('raw', pool, 0.7, 0));
  });

  it('clamps to the cap above it, exactly at the hard band edge too', () => {
    expect(oraclePriceUsd('aegis', pool, 1.1, 0)).toBe(1.071);
    expect(oraclePriceUsd('aegis', pool, 1.2, 0)).toBe(1.071);
    expect(sourceUnits(REF, 1.2)).toBe(126_000_000_000_000n);
  });

  it('answers the cap above the band (D15), null when stale; raw passes both until 24 h', () => {
    expect(oraclePriceUsd('aegis', pool, 1.2000001, 0)).toBeCloseTo(1.071, 12);
    expect(oraclePriceUsd('aegis', pool, 100, 0)).toBeCloseTo(1.071, 12);
    expect(oraclePriceUsd('raw', pool, 100, 0)).toBeCloseTo(105, 9);
    expect(oraclePriceUsd('aegis', pool, 1, 900)).toBeCloseTo(1.05, 12);
    expect(oraclePriceUsd('aegis', pool, 1, 901)).toBeNull();
    expect(oraclePriceUsd('raw', pool, 1, 6 * 3600)).toBeCloseTo(1.05, 12);
    expect(oraclePriceUsd('raw', pool, 1, 86_401)).toBeNull();
  });

  it('rejects a non-finite factor', () => {
    expect(() => sourceUnits(REF, Number.NaN)).toThrow();
  });
});

describe('market ladder', () => {
  it('shifts price and depth, and consumes levels as it sells', () => {
    const ladder = shiftLadder([{ price: 1, amount: 10 }, { price: 0.5, amount: 10 }], 0.9, 0.5);
    expect(ladder).toEqual([{ price: 0.9, amount: 5 }, { price: 0.45, amount: 5 }]);
    expect(sellAndConsume(ladder, 7)).toEqual({ proceedsUsd: 0.9 * 5 + 0.45 * 2, unsold: 0 });
    expect(sellAndConsume(ladder, 7)).toEqual({ proceedsUsd: 0.45 * 3, unsold: 4 });
  });
});

describe('liquidationRound', () => {
  const pos = (id: number, collateralTokens: number, debtUsd: number): Position => ({ id, collateralTokens, debtUsd, initialHealthFactor: 0 });

  it('liquidates HF < 1 worst first, repays proceeds / (1 + margin), the rest is bad debt', () => {
    const r = liquidationRound({
      positions: [pos(1, 100, 50), pos(2, 100, 90), pos(3, 100, 70)],
      oraclePriceUsd: 1,
      marketPriceUsd: 1,
      ladder: [{ price: 1, amount: 150 }],
      cFactor: 0.8,
      liquidatorMargin: 0.25,
    });
    // HF: 1.6, 0.889, 1.143 → only #2. Sells 100 at 1 → repays min(90, 100 / 1.25 = 80).
    expect(r.liquidatable).toBe(1);
    expect(r.liquidated).toBe(1);
    expect(r.repaidUsd).toBeCloseTo(80, 12);
    expect(r.badDebtUsd).toBeCloseTo(10, 12);
    expect(r.remaining.map((p) => p.id).sort()).toEqual([1, 3]);
  });

  it('a later liquidation sees the depth an earlier one used', () => {
    const r = liquidationRound({
      positions: [pos(1, 100, 85), pos(2, 100, 95)],
      oraclePriceUsd: 1,
      marketPriceUsd: 1,
      ladder: [{ price: 1, amount: 100 }, { price: 0.5, amount: 1000 }],
      cFactor: 0.8,
      liquidatorMargin: 0,
    });
    // #2 (worst) gets the 1.00 level, #1 gets 0.50.
    expect(r.repaidUsd).toBeCloseTo(95 + 50, 12);
    expect(r.badDebtUsd).toBeCloseTo(35, 12);
  });

  it('counts unfilled auctions as bad debt and blocked positions when the oracle reverts', () => {
    const unfilled = liquidationRound({ positions: [pos(1, 100, 90)], oraclePriceUsd: 1, marketPriceUsd: 1, ladder: [], cFactor: 0.8, liquidatorMargin: 0 });
    expect(unfilled).toMatchObject({ liquidatable: 1, liquidated: 0, unfilled: 1, badDebtUsd: 90 });
    const frozen = liquidationRound({ positions: [pos(1, 100, 90)], oraclePriceUsd: 1, marketPriceUsd: 1, ladder: [{ price: 1, amount: 100 }], cFactor: 0.8, liquidatorMargin: 0, collateralUnsellable: true });
    expect(frozen).toMatchObject({ unfilled: 1, badDebtUsd: 90 });
    const blocked = liquidationRound({ positions: [pos(1, 100, 90), pos(2, 100, 10)], oraclePriceUsd: null, marketPriceUsd: 1, ladder: [{ price: 1, amount: 100 }], cFactor: 0.8, liquidatorMargin: 0 });
    expect(blocked).toMatchObject({ liquidatable: 0, liquidated: 0, blocked: 1, badDebtUsd: 0 });
    expect(blocked.remaining).toHaveLength(2);
  });
});

describe('backstopCoverage', () => {
  it('is 1 without bad debt and the covered share otherwise', () => {
    expect(backstopCoverage(0, 100)).toEqual({ backstopUsd: 100, coverage: 1, uncoveredUsd: 0 });
    expect(backstopCoverage(50, 100)).toEqual({ backstopUsd: 100, coverage: 1, uncoveredUsd: 0 });
    expect(backstopCoverage(400, 100)).toEqual({ backstopUsd: 100, coverage: 0.25, uncoveredUsd: 300 });
  });
});

describe('oracle with the source history (D11)', () => {
  const twelve = (recent: number, f: number) => Array.from({ length: 12 }, (_, i) => (i < recent ? f : 1));

  it('falls back to the newest in-band record for an out-of-band latest price', () => {
    // Pumped above the band: the in-band record before it (×0.95) is used.
    expect(oracleWithHistory('aegis', windowed, [3, 0.95, 1, 1])).toBeCloseTo(1.05 * 0.95, 12);
    // Without the window: the stored last good price, the same ×0.95 read (D15).
    expect(oracleWithHistory('aegis', windowed, [3, 0.95], 0, withoutWindow(windowed.adapter))).toBeCloseTo(1.05 * 0.95, 12);
    // Nothing good stored and nothing in the window: the cap, never None.
    expect(oracleWithHistory('aegis', windowed, [3, 0.95], 0, withoutWindow(windowed.adapter), null)).toBeCloseTo(1.071, 12);
    // A stored price older than Blend's 24 h cannot stand in.
    expect(oracleWithHistory('aegis', windowed, [3, 3], 0, windowed.adapter, { factor: 0.9, ageSecs: 86_400 })).toBeCloseTo(1.071, 12);
    expect(oracleWithHistory('aegis', windowed, [3, 3], 0, windowed.adapter, { factor: 0.9, ageSecs: 3 * 3600 })).toBeCloseTo(1.05 * 0.9, 12);
    // Raw source: whatever the latest says.
    expect(oracleWithHistory('raw', windowed, [3, 0.95])).toBeCloseTo(3.15, 12);
  });

  it('passes a drop below the lower band at once, whatever the window holds (D14)', () => {
    for (let held = 1; held <= 12; held++) {
      const p = oracleWithHistory('aegis', windowed, twelve(held, 0.7));
      expect(p, `held ${held}`).toBeCloseTo(1.05 * 0.7, 12);
    }
  });
});

describe('Blend auction', () => {
  it('scales the lot up for 200 ledgers, then the bid down to 0 at 400', () => {
    expect(auctionModifiers(0)).toEqual({ lot: 0, bid: 1 });
    expect(auctionModifiers(100)).toEqual({ lot: 0.5, bid: 1 });
    expect(auctionModifiers(200)).toEqual({ lot: 1, bid: 1 });
    expect(auctionModifiers(300).bid).toBeCloseTo(0.5, 12);
    expect(auctionModifiers(400)).toEqual({ lot: 1, bid: 0 });
  });

  it('sizes a partial liquidation that leaves HF in [1.03, 1.15]', () => {
    // 1,000 tokens at 1.00, c 0.8, debt 850: HF 0.941.
    const p: Position = { id: 1, collateralTokens: 1000, debtUsd: 850, initialHealthFactor: 1 };
    const q = liquidationQuote(p, 1, 0.8)!;
    expect(q.full).toBe(false);
    const hf = ((1000 - q.lotTokens) * 0.8) / (850 * (1 - q.percent));
    expect(hf).toBeGreaterThanOrEqual(1.03);
    expect(hf).toBeLessThanOrEqual(1.15);
    // Lot = bid × incentive (1 + 0.2 / 2 = 1.1) at the oracle price.
    expect(q.lotTokens).toBeCloseTo(q.bidUsd * 1.1, 9);
    // Deep under water: full liquidation of everything.
    expect(liquidationQuote({ ...p, debtUsd: 990 }, 1, 0.8)).toMatchObject({ full: true, lotTokens: 1000, bidUsd: 990 });
  });

  it('fills at the first ledger where the scaled lot pays the bid plus margin', () => {
    const q = { percent: 1, lotTokens: 1000, bidUsd: 500, full: true };
    // Book at 1.00 for everything: 1000 × m ≥ 500 × 1.01 → m ≥ 0.505 → ledger 101.
    const fill = fillAuction(q, [{ price: 1, amount: 10_000 }], 0.01);
    expect(fill).toMatchObject({ block: 101, repaidUsd: 500 });
    expect(fill.lotTokens).toBeCloseTo(505, 9);
    // A book worth less than the bid: the bid falls after ledger 200.
    const thin = fillAuction({ ...q, bidUsd: 2000 }, [{ price: 1, amount: 10_000 }], 0);
    expect(thin.block).toBe(300);
    expect(thin.repaidUsd).toBeCloseTo(1000, 9);
    expect(fillAuction(q, [], 0).block).toBeNull();
  });
});

describe('usdToOracleUnits', () => {
  it('works for oracles of fewer than 4 decimals instead of throwing a BigInt RangeError', () => {
    expect(usdToOracleUnits(1.0798, 14)).toBe(107_980_000_000_000n);
    expect(usdToOracleUnits(1.08, 2)).toBe(108n);
    expect(usdToOracleUnits(1.0798, 3)).toBe(1_080n);
    expect(usdToOracleUnits(2, 0)).toBe(2n);
    expect(usdToOracleUnits(1.05, 14, 2)).toBe(105_000_000_000_000n);
  });

  it('refuses a price that would become ref_price 0 or is not a price', () => {
    expect(() => usdToOracleUnits(0.00004, 14)).toThrow(/ref_price 0/);
    expect(() => usdToOracleUnits(1, 2, 4)).not.toThrow();
    expect(() => usdToOracleUnits(0.004, 2)).toThrow(RangeError);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => usdToOracleUnits(bad, 14)).toThrow(RangeError);
    expect(() => usdToOracleUnits(1, -1)).toThrow(RangeError);
  });

  it('sourceUnits keeps full bigint precision above 2^53 (18-decimal oracle)', () => {
    const ref = 1_080_000_000_000_000_001n; // 1.08 USD at 18 decimals, last digit matters
    expect(sourceUnits(ref, 1)).toBe(ref);
    expect(sourceUnits(ref, 2)).toBe(ref * 2n);
  });
});
