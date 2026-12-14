import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { supplyBinding } from '../src/binding.ts';
import { ConfigError, loadRiskConfig, parseRiskConfig } from '../src/config.ts';
import { fatTailZ, lnGamma, normalCdf, studentTCdf, studentTQuantile } from '../src/tails.ts';
import { ceilToStep, clamp, floorSignificant, floorToStep, fmtPct, toBlendRatio, toFixedPoint } from '../src/units.ts';

describe('supplyBinding', () => {
  const none = { liquidity: Infinity, poolSize: null, manipulation: null, jumpRisk: null, volume: null };

  it('names the smallest limit', () => {
    expect(supplyBinding({ ...none, liquidity: 500, poolSize: 900, manipulation: 300, volume: 800 })).toBe('manipulation');
    expect(supplyBinding({ ...none, liquidity: 500, jumpRisk: 100 })).toBe('jump_risk');
    expect(supplyBinding({ ...none, liquidity: 500, volume: 40 })).toBe('volume');
    expect(supplyBinding({ ...none, liquidity: 10, poolSize: 20 })).toBe('liquidity');
  });

  it('settles ties in a fixed order, including near-equal floats', () => {
    expect(supplyBinding({ ...none, liquidity: 100, poolSize: 100, manipulation: 100 })).toBe('liquidity');
    expect(supplyBinding({ ...none, liquidity: 100 + 1e-12, manipulation: 100 })).toBe('liquidity');
    expect(supplyBinding({ ...none, poolSize: 7, manipulation: 7 })).toBe('pool_size');
  });

  it('treats a zero limit as binding and falls back to volume when nothing is finite', () => {
    expect(supplyBinding({ ...none, liquidity: 50, volume: 0 })).toBe('volume');
    expect(supplyBinding(none)).toBe('volume');
  });
});

describe('units', () => {
  it('rounds to a step without float noise', () => {
    expect(floorToStep(0.83 - 1e-15, 0.01)).toBe(0.83);
    expect(floorToStep(0.8349, 0.01)).toBe(0.83);
    expect(ceilToStep(0.8301, 0.01)).toBe(0.84);
    expect(ceilToStep(0.83, 0.01)).toBe(0.83);
    expect(floorToStep(1234, 25)).toBe(1225);
  });

  it('floors to significant digits and handles non-positive input', () => {
    expect(floorSignificant(256_370, 2)).toBe(250_000);
    expect(floorSignificant(0.0456, 1)).toBeCloseTo(0.04, 12);
    expect(floorSignificant(0, 2)).toBe(0);
    expect(floorSignificant(-5, 2)).toBe(0);
    expect(floorSignificant(Number.POSITIVE_INFINITY, 2)).toBe(Number.POSITIVE_INFINITY);
  });

  it('converts to fixed point and Blend ratios', () => {
    expect(toFixedPoint(0, 7)).toBe('0');
    expect(toFixedPoint(1.5, 0)).toBe('2');
    expect(toFixedPoint(1e21, 0)).toBe('1000000000000000000000');
    expect(() => toFixedPoint(1, -1)).toThrow(RangeError);
    expect(() => toFixedPoint(1, 31)).toThrow(RangeError);
    expect(() => toFixedPoint(Number.POSITIVE_INFINITY, 7)).toThrow(RangeError);
    expect(toBlendRatio(0.83)).toBe(8_300_000);
    expect(clamp(5, 1, 3)).toBe(3);
    expect(fmtPct(0.0123)).toBe('1.23%');
  });
});

describe('tails', () => {
  it('matches known values', () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 7);
    expect(normalCdf(1.96)).toBeCloseTo(0.975, 4);
    expect(normalCdf(-1.96)).toBeCloseTo(0.025, 4);
    expect(lnGamma(5)).toBeCloseTo(Math.log(24), 9);
    expect(studentTCdf(0, 7)).toBeCloseTo(0.5, 9);
    expect(studentTQuantile(0.975, 10)).toBeCloseTo(2.2281, 3);
    expect(studentTQuantile(0.975, 1000)).toBeCloseTo(1.9623, 2);
  });

  it('rejects out-of-range arguments', () => {
    expect(() => studentTQuantile(0.5, 5)).toThrow(RangeError);
    expect(() => studentTQuantile(1, 5)).toThrow(RangeError);
    expect(() => studentTQuantile(0.9, 0)).toThrow(RangeError);
  });

  it('widens z only for positive excess kurtosis, never below the normal z', () => {
    expect(fatTailZ(1.645, null, 3)).toEqual({ z: 1.645, df: null });
    expect(fatTailZ(1.645, 0, 3)).toEqual({ z: 1.645, df: null });
    expect(fatTailZ(1.645, -1, 3)).toEqual({ z: 1.645, df: null });
    const fat = fatTailZ(1.645, 6, 3);
    expect(fat.df).toBe(5);
    expect(fat.z).toBeGreaterThanOrEqual(1.645);
    // A tiny kurtosis gives a huge df: z stays at the normal z.
    expect(fatTailZ(1.645, 0.01, 3).z).toBeGreaterThanOrEqual(1.645);
  });
});

describe('config validation', () => {
  const raw = JSON.parse(readFileSync(new URL('../config/risk-config.json', import.meta.url), 'utf8'));

  it('rejects a cFactor range with min above max', () => {
    expect(() => parseRiskConfig({ ...raw, cFactor: { ...raw.cFactor, min: 0.9, max: 0.5 } })).toThrow(/cFactor.min must be ≤ cFactor.max/);
  });

  it('does not switch the thin-market limit off when its keys are missing', () => {
    const { volumeDays: _v, ...noDays } = raw.supplyCap;
    const { minTrades7d: _m, ...noTrades } = raw.supplyCap;
    expect(() => parseRiskConfig({ ...raw, supplyCap: noDays })).toThrow(/supplyCap.volumeDays/);
    expect(() => parseRiskConfig({ ...raw, supplyCap: noTrades })).toThrow(/supplyCap.minTrades7d/);
    expect(parseRiskConfig({ ...raw, supplyCap: { ...raw.supplyCap, volumeDays: 0 } }).supplyCap.volumeDays).toBe(0);
  });

  it('rejects an empty downward grid and a fall of 100% or more', () => {
    expect(() => parseRiskConfig({ ...raw, manipulation: { ...raw.manipulation, downwardGridBps: 500, downwardGridMaxBps: 100 } })).toThrow(/downward grid is empty/);
    expect(() => parseRiskConfig({ ...raw, manipulation: { ...raw.manipulation, downwardMovesPct: [5, 100] } })).toThrow(/must be < 100/);
  });

  it('rejects a missing section and a non-string version', () => {
    const { haircuts: _h, ...noHaircuts } = raw;
    expect(() => parseRiskConfig(noHaircuts)).toThrow(ConfigError);
    expect(() => parseRiskConfig({ ...raw, version: 1 })).toThrow(/version/);
    expect(() => parseRiskConfig(null)).toThrow(ConfigError);
    expect(() => parseRiskConfig([])).toThrow(ConfigError);
  });

  it('reports a missing or broken config file by name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aegis-cfg-'));
    expect(() => loadRiskConfig(join(dir, 'nope.json'))).toThrow(/Cannot read config/);
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{"version": ');
    expect(() => loadRiskConfig(bad)).toThrow(/Cannot read config/);
  });
});

describe('fatTailZ guards and extremes', () => {
  it('rejects a minDf that makes the unit-variance scaling undefined', () => {
    expect(() => fatTailZ(2.326, 5, 2)).toThrow(/minDf/);
    expect(() => fatTailZ(2.326, 5, Number.NaN)).toThrow(/minDf/);
  });

  it('rejects a non-positive z', () => {
    expect(() => fatTailZ(0, 5, 4.5)).toThrow(/zNormal/);
  });

  it('never goes below the normal z and stays finite for extreme kurtosis', () => {
    for (const k of [0.01, 1, 10, 1e3, 1e9, Number.POSITIVE_INFINITY]) {
      const r = fatTailZ(2.326, k, 4.5);
      expect(r.z).toBeGreaterThanOrEqual(2.326);
      expect(Number.isFinite(r.z)).toBe(true);
    }
  });

  it('is monotone in kurtosis and ignores NaN or negative kurtosis', () => {
    expect(fatTailZ(2.326, 3, 4.5).z).toBeLessThanOrEqual(fatTailZ(2.326, 30, 4.5).z);
    expect(fatTailZ(2.326, Number.NaN, 4.5)).toEqual({ z: 2.326, df: null });
    expect(fatTailZ(2.326, -1, 4.5)).toEqual({ z: 2.326, df: null });
  });
});

describe('units edge cases', () => {
  it('toFixedPoint rejects negative, NaN and Infinity with a clear error', () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => toFixedPoint(bad, 7)).toThrow(/toFixedPoint/);
    expect(() => toFixedPoint(1, 31)).toThrow(/bad decimals/);
  });

  it('floorSignificant leaves zero, negatives and NaN safe', () => {
    expect(floorSignificant(0, 2)).toBe(0);
    expect(floorSignificant(-5, 2)).toBe(0);
    expect(floorSignificant(256_370, 2)).toBe(250_000);
  });

  it('clamp and toBlendRatio hold the boundaries', () => {
    expect(clamp(5, 0, 1)).toBe(1);
    expect(clamp(-5, 0, 1)).toBe(0);
    expect(toBlendRatio(0.8)).toBe(8_000_000);
    expect(toBlendRatio(1)).toBe(10_000_000);
  });
});
