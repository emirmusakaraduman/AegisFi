import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { maxProtectedLossPerToken, victimLossPerToken } from '../src/downward.ts';
import { loadRiskConfig } from '../src/config.ts';
import { recommend } from '../src/recommend.ts';
import { ceilToStep, floorToStep, toBlendRatio, toFixedPoint } from '../src/units.ts';
import { adapterConfigErrors, reserveConfigErrors } from '../src/validate.ts';
import { makeCard } from './fixtures.ts';

const CONFIG = loadRiskConfig();
const NOW = new Date('2026-12-04T12:00:00Z');

// The numbers below are worked out by hand from the fixture (makeCard) and risk-config.json,
// not by calling the code under test:
//   bids 10,000 @ 1.00 and 10,000 @ 0.98; USD mid 1.005; daily σ 1%; z 2.326; 1 day; 1-day ref interval.
//   h_vol = 2.326 × 0.01 × √1 = 0.02326;  stress drop (1-day interval) is the same 0.02326.
//   h_liq: the 20,000 tokens sell for 10,000 + 9,800 = 19,800, an average of 0.99 → 0.01.
//   c from haircuts = 1 − (0.02326 + 0.01 + 0) = 0.96674.
//   cap = 350 bps → 1.035. Manipulation limit = floor₂((1 − 0.02326 − 0.01) / 1.035) = floor₂(0.93403) = 0.93.
//   c = 0.93. Liquidity limit: 20,000 + (19,800 − 0.95 × 20,000) / 0.95 = 20,842.105 → supply cap 20,000 (2 digits).
//   B_max = 20,000 × 1.035 × 0.93 = 19,251.
describe('golden values worked out by hand', () => {
  const r = recommend(makeCard(), { liquidationDays: 1, targetPoolSizeUsd: 1_000_000, backstopUsd: 10_000_000 }, { config: CONFIG, now: NOW });
  const a = r.analysis!;

  it('haircuts, c_factor and the manipulation limit', () => {
    expect(a.haircuts.hVol.value).toBeCloseTo(0.02326, 12);
    expect(a.manipulation.stressDrop).toBeCloseTo(0.02326, 12);
    expect(a.haircuts.hLiq.value).toBeCloseTo(0.01, 12);
    expect(a.haircuts.cFactorFromHaircuts).toBeCloseTo(0.96674, 12);
    expect(a.haircuts.cFactorManipulationLimit).toBe(0.93);
    expect(r.recommendations!.rwaReserve.c_factor).toMatchObject({ value: 0.93, onChain: 9_300_000 });
  });

  it('supply cap and the borrow bound', () => {
    expect(a.supplyCap.candidates.liquidity).toBeCloseTo(20_842.105263, 5);
    expect(a.supplyCap).toMatchObject({ tokens: 20_000, binding: 'liquidity' });
    expect(a.prices.capPriceUsd).toBeCloseTo(1.035, 12);
    expect(a.bounds.maxBorrowUsd).toBeCloseTo(19_251, 9);
    expect(r.recommendations!.rwaReserve.supply_cap.onChain).toBe('200000000000'); // 20,000 × 10^7
  });
});

describe('unit helpers (properties)', () => {
  it('toBlendRatio never rounds up, and is within one unit of the value', () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1, noNaN: true }), (x) => {
        const u = toBlendRatio(x);
        expect(u / 1e7).toBeLessThanOrEqual(x + 1e-9);
        expect(u / 1e7).toBeGreaterThan(x - 1.1e-7);
      }),
    );
  });

  it('floorToStep ≤ x ≤ ceilToStep, both on the step grid', () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1000, noNaN: true }), fc.constantFrom(0.01, 0.05, 25, 0.5), (x, step) => {
        const lo = floorToStep(x, step);
        const hi = ceilToStep(x, step);
        expect(lo).toBeLessThanOrEqual(x + 1e-6);
        expect(hi).toBeGreaterThanOrEqual(x - 1e-6);
        expect(hi - lo).toBeLessThanOrEqual(step * (1 + 1e-9) + 1e-9);
      }),
    );
  });

  it('toFixedPoint is the decimal expansion within half a unit', () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1e6, noNaN: true }), fc.integer({ min: 0, max: 14 }), (x, d) => {
        const units = BigInt(toFixedPoint(x, d));
        expect(Math.abs(Number(units) / 10 ** d - x)).toBeLessThanOrEqual(0.5 / 10 ** d + x * 1e-12);
      }),
    );
  });
});

describe('D12 loss model (properties)', () => {
  it('a victim never loses more than the equity, nor less than nothing, and nothing while HF ≥ 1', () => {
    fc.assert(
      fc.property(fc.double({ min: 1.001, max: 3, noNaN: true }), fc.double({ min: 0.001, max: 0.95, noNaN: true }), fc.double({ min: 0.1, max: 0.95, noNaN: true }), (hf0, d, c) => {
        const loss = victimLossPerToken(hf0, d, c);
        expect(loss).toBeGreaterThanOrEqual(0);
        expect(loss).toBeLessThanOrEqual(1 - c / hf0 + 1e-12);
        if (hf0 * (1 - d) >= 1) expect(loss).toBe(0);
      }),
    );
  });

  it('the protected-range maximum is never below any sampled borrower', () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 0.2, noNaN: true }), fc.double({ min: 0.05, max: 0.9, noNaN: true }), fc.double({ min: 0.3, max: 0.95, noNaN: true }), (low, d, c) => {
        fc.pre(d > low);
        const worst = maxProtectedLossPerToken(low, d, c);
        const lo = 1 / (1 - low);
        const hi = 1 / (1 - d);
        for (const t of [0, 0.25, 0.5, 0.75]) expect(victimLossPerToken(lo + (hi - lo) * t, d, c)).toBeLessThanOrEqual(worst + 1e-12);
      }),
      { numRuns: 60 },
    );
  });
});

describe('recommend invariants over random inputs', () => {
  it('a RECOMMENDED report is internally consistent and valid on-chain', () => {
    fc.assert(
      fc.property(
        fc.record({
          vol: fc.double({ min: 0.2, max: 4, noNaN: true }),
          pool: fc.integer({ min: 20_000, max: 50_000_000 }),
          backstop: fc.integer({ min: 0, max: 20_000_000 }),
          days: fc.double({ min: 0.5, max: 5, noNaN: true }),
          freeze: fc.boolean(),
          clawback: fc.boolean(),
        }),
        (x) => {
          const r = recommend(makeCard({ dailyVolPct: x.vol, freeze: x.freeze, clawback: x.clawback }), { liquidationDays: x.days, targetPoolSizeUsd: x.pool, backstopUsd: x.backstop }, { config: CONFIG, now: NOW });
          if (r.verdict.status !== 'RECOMMENDED') return;
          const a = r.analysis!;
          const rec = r.recommendations!;
          const c = rec.rwaReserve.c_factor.value;
          const S = a.supplyCap.tokens;
          const cap = rec.adapter.rwa.cap_bps.value / 10_000;
          // The headline claim: B_max = supply_cap × cap price × c_factor, and it fits the pool.
          expect(a.bounds.maxBorrowUsd).toBeCloseTo(S * a.prices.refPriceUsd * (1 + cap) * c, 6);
          expect(a.bounds.maxBorrowUsd).toBeLessThanOrEqual(x.pool * CONFIG.debtReserve.maxUtilCeiling + 1e-6);
          // c_factor is on the grid, inside the limits, never above either haircut bound, and borrowing at the cap stays below the stressed fair price.
          expect(c).toBeGreaterThanOrEqual(CONFIG.cFactor.min);
          expect(c).toBeLessThanOrEqual(CONFIG.cFactor.max);
          expect(c).toBeLessThanOrEqual(a.haircuts.cFactorFromHaircuts + 1e-12);
          expect(c).toBeLessThanOrEqual(a.haircuts.cFactorManipulationLimit + 1e-12);
          expect((1 + cap) * c).toBeLessThanOrEqual(1 - a.manipulation.stressDrop - CONFIG.manipulation.safetyMargin + 1e-9);
          // An issuer that can freeze or claw back: the backstop covers B_max up to its multiple.
          if ((x.freeze || x.clawback) && x.backstop >= 0) expect(a.bounds.maxBorrowUsd).toBeLessThanOrEqual(x.backstop * CONFIG.jumpRisk.backstopMultiple + 1e-6);
          // On-chain integers never exceed the real values.
          expect(rec.rwaReserve.config.c_factor / 1e7).toBeLessThanOrEqual(c + 1e-9);
          expect(reserveConfigErrors(rec.rwaReserve.config)).toEqual([]);
          expect(adapterConfigErrors(rec.adapter.rwa.config)).toEqual([]);
        },
      ),
      { numRuns: 80 },
    );
  });
});
