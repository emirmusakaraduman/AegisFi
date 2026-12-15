import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseRiskCard } from '../src/card.ts';
import { ConfigError, loadRiskConfig, parseRiskConfig } from '../src/config.ts';
import { recommend } from '../src/recommend.ts';
import { reserveConfigErrors } from '../src/validate.ts';
import { makeCard } from './fixtures.ts';

const raw = JSON.parse(readFileSync(new URL('../config/risk-config.json', import.meta.url), 'utf8'));
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const BASE = { liquidationDays: 1, targetPoolSizeUsd: 1_000_000, backstopUsd: 10_000_000 };
const NOW = new Date('2026-12-04T12:00:00Z');

describe('config hygiene', () => {
  it('rejects unknown keys at every level, naming the path', () => {
    const top = { ...clone(raw), extra: 1 };
    expect(() => parseRiskConfig(top)).toThrow(/config has unknown key\(s\): extra/);
    const nested = clone(raw);
    nested.adapter.minCapBp = 100; // a typo of minCapBps next to the real key
    expect(() => parseRiskConfig(nested)).toThrow(/adapter has unknown key\(s\): minCapBp/);
    const perClass = clone(raw);
    perClass.volatility.dailyFloor.crypto = 0.1;
    expect(() => parseRiskConfig(perClass)).toThrow(/volatility.dailyFloor has unknown key\(s\): crypto/);
    const deep = clone(raw);
    deep.poolScan.deepMarketAssets.devnet = [];
    expect(() => parseRiskConfig(deep)).toThrow(/deepMarketAssets has unknown key\(s\): devnet/);
  });

  it('still accepts the shipped file, and the parse leaves no tracking behind', () => {
    expect(() => loadRiskConfig()).not.toThrow();
    expect(() => parseRiskConfig(clone(raw))).not.toThrow();
    // A failed parse must not leave the next one tracking: a second parse of a valid config passes.
    expect(() => parseRiskConfig({ ...clone(raw), extra: 1 })).toThrow(ConfigError);
    expect(() => parseRiskConfig(clone(raw))).not.toThrow();
  });

  it('keeps the debt asset reference price near 1 (D2)', () => {
    for (const bad of [0, 0.5, 1.2, 100]) {
      const c = clone(raw);
      c.adapter.debtAssetRefPrice = bad;
      expect(() => parseRiskConfig(c)).toThrow(/adapter.debtAssetRefPrice/);
    }
    const ok = clone(raw);
    ok.adapter.debtAssetRefPrice = 1.001;
    expect(parseRiskConfig(ok).adapter.debtAssetRefPrice).toBe(1.001);
  });

  it('supply_cap must fit i128', () => {
    const cfg = loadRiskConfig();
    const reserve = recommend(makeCard(), BASE, { config: cfg, now: NOW }).recommendations!.rwaReserve.config;
    expect(reserveConfigErrors(reserve)).toEqual([]);
    expect(reserveConfigErrors({ ...reserve, supply_cap: (2n ** 127n - 1n).toString() })).toEqual([]);
    expect(reserveConfigErrors({ ...reserve, supply_cap: (2n ** 127n).toString() })).toContain('supply_cap does not fit i128');
  });
});

describe('decimals and tiny prices', () => {
  it('works with a token or oracle of few decimals', () => {
    for (const decimals of [0, 2, 3, 7]) {
      const r = recommend(makeCard({ decimals }), BASE, { config: loadRiskConfig(), now: NOW });
      expect(r.verdict.status).toBe('RECOMMENDED');
      expect(r.recommendations!.rwaReserve.config.decimals).toBe(decimals);
    }
  });

  it('refuses a reference price that is 0 in the oracle decimals, instead of emitting ref_price 0', () => {
    const r = recommend(makeCard({ nav: 1e-17 }), BASE, { config: loadRiskConfig(), now: NOW });
    expect(r.verdict.status).toBe('NOT_ELIGIBLE');
    expect(r.findings.map((f) => f.code)).toContain('REF_PRICE_UNREPRESENTABLE');
    expect(r.recommendations).toBeNull();
  });

  it('warns when ref_price has fewer than 5 digits in the oracle decimals', () => {
    const card = makeCard({ nav: 1e-11 }); // 1,000 units at 14 decimals
    const r = recommend(card, BASE, { config: loadRiskConfig(), now: NOW });
    expect(r.findings.map((f) => f.code)).toContain('REF_PRICE_COARSE');
  });
});

describe('source resolution', () => {
  it('uses the default and says so when the oracle reports no resolution', () => {
    const card = makeCard();
    const withNull = { ...card, priceSource: { ...card.priceSource, quote: { ...card.priceSource.quote!, resolution: null } } };
    expect(parseRiskCard(JSON.parse(JSON.stringify(withNull))).priceSource.quote!.resolution).toBeNull();
    const r = recommend(withNull, BASE, { config: loadRiskConfig(), now: NOW });
    expect(r.findings.map((f) => f.code)).toContain('SOURCE_RESOLUTION_DEFAULTED');
    expect(r.analysis!.prices.sourceResolutionSecs).toBe(loadRiskConfig().adapter.defaultResolutionSecs);
    expect(recommend(card, BASE, { config: loadRiskConfig(), now: NOW }).findings.map((f) => f.code)).not.toContain('SOURCE_RESOLUTION_DEFAULTED');
  });
});
