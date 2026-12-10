import { victimLossPerToken } from '@aegisfi/risk-engine';
import { describe, expect, it } from 'vitest';
import { liquidationQuote } from '../src/model.ts';

// D12 (risk-engine src/downward.ts) re-implements this package's Blend liquidation sizing.
describe('D12 loss model matches the simulator liquidation quote', () => {
  it('gives the same victim loss for a grid of positions, pushes and c_factors', () => {
    const ref = 1.08;
    const tokens = 1_000;
    let compared = 0;
    for (const cFactor of [0.6, 0.75, 0.81, 0.9]) {
      for (const hf0 of [1.02, 1.05, 1.111, 1.2, 1.4, 1.8]) {
        for (const d of [0.02, 0.05, 0.1, 0.15, 0.25, 0.4, 0.6]) {
          const debtUsd = (tokens * ref * cFactor) / hf0;
          const oracle = ref * (1 - d);
          const hf = (tokens * oracle * cFactor) / debtUsd;
          const q = hf < 1 ? liquidationQuote({ id: 0, collateralTokens: tokens, debtUsd, initialHealthFactor: hf0 }, oracle, cFactor) : null;
          const simLoss = q ? Math.max(0, q.lotTokens * ref - q.bidUsd) : 0;
          expect(victimLossPerToken(hf0, d, cFactor) * tokens * ref).toBeCloseTo(simLoss, 6);
          if (q) compared++;
        }
      }
    }
    expect(compared).toBeGreaterThan(20);
  });
});
