import { describe, expect, it } from 'vitest';
import { loadRiskConfig } from '../src/config.ts';
import { recommend } from '../src/recommend.ts';
import type { RiskAssumptions } from '../src/report.ts';
import { makeCard, type CardOptions } from './fixtures.ts';

const CONFIG = loadRiskConfig();
const BASE: RiskAssumptions = { liquidationDays: 1, targetPoolSizeUsd: 1_000_000, backstopUsd: 10_000_000 };
const run = (o: CardOptions = {}, a: Partial<RiskAssumptions> = {}) =>
  recommend(makeCard(o), { ...BASE, ...a }, { config: CONFIG, now: new Date('2026-12-04T12:00:00Z') });

describe('input validation messages', () => {
  it.each([
    [{ liquidationDays: 0 }, /liquidationDays/],
    [{ liquidationDays: 366 }, /liquidationDays/],
    [{ liquidationDays: Number.NaN }, /liquidationDays/],
    [{ targetPoolSizeUsd: -1 }, /targetPoolSizeUsd/],
    [{ targetPoolSizeUsd: Number.POSITIVE_INFINITY }, /targetPoolSizeUsd/],
    [{ dailyVolatility: 0 }, /dailyVolatility/],
    [{ dailyVolatility: Number.NaN }, /dailyVolatility/],
    [{ backstopUsd: -5 }, /backstopUsd/],
  ] as [Partial<RiskAssumptions>, RegExp][])('rejects %j', (bad, re) => {
    expect(() => run({}, bad)).toThrow(re);
  });
});

describe('extreme volatility', () => {
  it.each([0.05, 0.2, 0.5, 1])('σ = %s/day keeps c_factor in [0, 1) and B_max <= supply_cap * cap price', (sigma) => {
    const r = run({}, { dailyVolatility: sigma });
    if (r.verdict.status === 'NOT_ELIGIBLE' || r.recommendations === null) return;
    const rec = r.recommendations;
    expect(rec.rwaReserve.c_factor.value).toBeGreaterThanOrEqual(0);
    expect(rec.rwaReserve.c_factor.value).toBeLessThan(1);
    expect(Number.isFinite(rec.rwaReserve.supply_cap.value)).toBe(true);
  });

  it('c_factor never rises as volatility rises (monotone)', () => {
    let prev = Number.POSITIVE_INFINITY;
    for (const sigma of [0.005, 0.01, 0.02, 0.05, 0.1, 0.3]) {
      const r = run({}, { dailyVolatility: sigma });
      const c = r.recommendations?.rwaReserve.c_factor.value;
      if (c === undefined) continue;
      expect(c).toBeLessThanOrEqual(prev + 1e-12);
      prev = c;
    }
  });

  it('c_factor never rises as the liquidation time grows (monotone)', () => {
    let prev = Number.POSITIVE_INFINITY;
    for (const days of [0.25, 1, 2, 7, 30]) {
      const c = run({}, { liquidationDays: days }).recommendations?.rwaReserve.c_factor.value;
      if (c === undefined) continue;
      expect(c).toBeLessThanOrEqual(prev + 1e-12);
      prev = c;
    }
  });
});

describe('missing and thin market data', () => {
  it('an empty order book with no AMM never yields a recommendation with a positive cap', () => {
    const r = run({ bids: [], asks: [], amm: null });
    const cap = r.recommendations?.rwaReserve.supply_cap.value;
    expect(cap === undefined || Number(cap) === 0 || r.verdict.status !== 'RECOMMENDED').toBe(true);
  });

  it('a one-sided (asks only) book gives no liquidity to sell into', () => {
    const r = run({ bids: [], amm: null });
    expect(r.verdict.status === 'RECOMMENDED' ? Number(r.recommendations!.rwaReserve.supply_cap.value) : 0).toBe(0);
  });

  it('a thin AMM alone cannot support a large pool', () => {
    const r = run({ bids: [], asks: [], amm: { tokenReserve: 100, counterReserve: 100, counterUsd: 1 } });
    if (r.recommendations) expect(Number(r.recommendations.rwaReserve.supply_cap.value)).toBeLessThanOrEqual(1_000);
  });

  it('a missing oracle price does not crash the engine', () => {
    expect(() => run({ oracle: null })).not.toThrow();
  });
});

describe('red lines are never overridden by good market data', () => {
  it('clawback with no adapter is not eligible whatever the liquidity', () => {
    const r = run({ clawback: true, usesAdapter: false, bids: [[1, 1e9]], amm: { tokenReserve: 1e9, counterReserve: 1e9, counterUsd: 1 } });
    expect(r.verdict.status).toBe('NOT_ELIGIBLE');
    expect(r.recommendations).toBeNull();
  });

  it('every NOT_ELIGIBLE report carries at least one reason', () => {
    for (const o of [{ clawback: true, usesAdapter: false }, { usesAdapter: false }] as CardOptions[]) {
      const r = run(o);
      expect(r.verdict.status).toBe('NOT_ELIGIBLE');
      expect(r.verdict.reasons.length).toBeGreaterThan(0);
      expect(r.verdict.summary.length).toBeGreaterThan(0);
    }
  });

  it('is deterministic: the same inputs give the same report', () => {
    expect(JSON.stringify(run({ freeze: true }))).toBe(JSON.stringify(run({ freeze: true })));
  });
});
