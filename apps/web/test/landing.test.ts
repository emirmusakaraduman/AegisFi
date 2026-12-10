import { describe, expect, it } from 'vitest';
import { SCENARIO_IDS } from '@aegisfi/simulator/scenario-list';
import { landingData } from '../lib/landing-data.ts';

describe('landing page numbers come from the committed example reports', () => {
  const d = landingData();

  it('the scenario count is the simulator scenario list', () => {
    expect(d.scenarioCount).toBe(SCENARIO_IDS.length);
  });

  it('the YieldBlox figures are the replay, with and without the adapter', () => {
    expect(d.yieldblox.borrowedWithoutUsd).toBe(1000196.7);
    expect(d.yieldblox.borrowedWithUsd).toBe(11140.97);
    expect(d.yieldblox.adapterPriceUsd).toBe(1.071);
    expect(d.yieldblox.sourcePriceUsd).toBeGreaterThan(d.yieldblox.adapterPriceUsd);
  });

  it('the USTRY proposal is a positive borrow bound', () => {
    expect(d.ustryMaxBorrowUsd).toBeGreaterThan(0);
  });
});
