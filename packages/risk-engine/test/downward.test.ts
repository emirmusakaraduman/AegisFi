import { describe, expect, it } from 'vitest';
import { downwardLimit, maxProtectedLossPerToken, victimLossPerToken } from '../src/downward.ts';

describe('D12: downward manipulation bound', () => {
  it('loses nothing while the pushed price leaves HF ≥ 1', () => {
    expect(victimLossPerToken(1.2, 0.1, 0.8)).toBe(0); // 1.2 × 0.9 = 1.08
    expect(victimLossPerToken(1.111, 0.09, 0.8)).toBe(0);
  });

  it('sizes a partial liquidation like Blend (HF after in [1.03, 1.15])', () => {
    // HF 1.111 at the fair price, oracle −15%: HF 0.944. Debt 0.72, incentive 1.1.
    const cF = 0.8;
    const debt = cF / 1.111;
    const loss = victimLossPerToken(1.111, 0.15, cF);
    expect(loss).toBeGreaterThan(0);
    // The loss is the lot at the fair price minus the repaid debt: below the whole equity.
    expect(loss).toBeLessThan(1 - debt);
  });

  it('takes the whole equity when 95% would empty the collateral', () => {
    // HF 1.05 at the fair price, oracle −50%: lot at 95% exceeds the collateral.
    expect(victimLossPerToken(1.05, 0.5, 0.8)).toBeCloseTo(1 - 0.8 / 1.05, 12);
  });

  it('protects nobody above the band and grows with the depth below it', () => {
    expect(maxProtectedLossPerToken(0.1, 0.1, 0.8)).toBe(0);
    expect(maxProtectedLossPerToken(0.1, 0.05, 0.8)).toBe(0);
    const a = maxProtectedLossPerToken(0.1, 0.15, 0.8);
    const b = maxProtectedLossPerToken(0.1, 0.3, 0.8);
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(a);
  });

  it('limits the supply cap to cost / (k × loss) at the tightest depth', () => {
    const points = [
      { d: 0.15, costUsd: 3_000 },
      { d: 0.3, costUsd: 3_000 },
    ];
    const r = downwardLimit(points, 0.1, 0.8, 2, 3);
    const lossDeep = maxProtectedLossPerToken(0.1, 0.3, 0.8) * 2;
    expect(r.worst?.d).toBe(0.3);
    expect(r.limitTokens).toBeCloseTo(3_000 / (3 * lossDeep), 9);
    expect(downwardLimit([{ d: 0.05, costUsd: 0 }], 0.1, 0.8, 1, 3)).toEqual({ limitTokens: null, worst: null });
  });

  it('sampling is dense enough: the default grid matches a 20x finer one within 0.1%', () => {
    for (const low of [0, 0.05, 0.1, 0.2]) {
      for (const c of [0.3, 0.5, 0.7, 0.8, 0.9]) {
        for (const d of [0.06, 0.1, 0.15, 0.2, 0.3, 0.5, 0.8]) {
          const coarse = maxProtectedLossPerToken(low, d, c);
          const fine = maxProtectedLossPerToken(low, d, c, 40_000);
          expect(Math.abs(fine - coarse)).toBeLessThanOrEqual(1e-3 * Math.max(fine, 1e-12));
          // The old 24-point grid could understate the loss; it must never beat the dense grid.
          expect(maxProtectedLossPerToken(low, d, c, 24)).toBeLessThanOrEqual(fine + 1e-12);
        }
      }
    }
  });
});
