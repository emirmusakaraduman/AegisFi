import { describe, expect, it } from 'vitest';
import { I128_MAX, U64_MAX, adapterPrice, blendLoadPrice, capPrice, checkPrice, isRepresentable, lastprice, rawPrice, scaledLimit, validateConfig, type AssetConfig } from '../src/adapter.ts';

/**
 * Values the contract can never receive (XDR types i128 / u32 / u64). The
 * mirror must not compute with them: validateConfig says no, the price
 * functions throw instead of returning an answer the contract never could.
 */
const ok: AssetConfig = { mode: 'Guarded', refPrice: 105_000_000_000_000n, capBps: 200, hardBandBps: 2000, lowBandBps: 2000, windowSecs: 0n, maxAgeSecs: 900n, maxRefStepBps: 100, minRefIntervalSecs: 3_600n };
const NOW = 1_800_000_000n;

describe('on-chain type domains', () => {
  it.each<[string, Partial<AssetConfig>]>([
    ['negative cap_bps', { capBps: -100 }],
    ['fractional cap_bps', { capBps: 1.5 }],
    ['cap_bps above u32', { capBps: 2 ** 32, hardBandBps: 2 ** 32 }],
    ['hard_band_bps above u32', { hardBandBps: 2 ** 32 }],
    ['NaN hard_band_bps', { hardBandBps: Number.NaN }],
    ['ref_price above i128', { refPrice: I128_MAX + 1n }],
    ['negative max_age', { maxAgeSecs: -1n }],
    ['max_age above u64', { maxAgeSecs: U64_MAX + 1n }],
    ['negative low_band_bps', { lowBandBps: -1 }],
    ['window as a number', { windowSecs: 60 as unknown as bigint }],
    ['negative window', { windowSecs: -1n }],
    ['fractional max_ref_step_bps', { maxRefStepBps: 0.5 }],
    ['unknown mode', { mode: 'Other' as AssetConfig['mode'] }],
  ])('rejects %s', (_, patch) => {
    const c = { ...ok, ...patch };
    expect(isRepresentable(c)).toBe(false);
    expect(validateConfig(c)).toBe(false);
    expect(() => checkPrice(c, { price: 1n, timestamp: NOW }, NOW)).toThrow(RangeError);
    expect(() => lastprice(c, { price: 1n, timestamp: NOW }, NOW)).toThrow(RangeError);
  });

  it('a negative cap_bps would otherwise cap below ref: the old mirror accepted it', () => {
    expect(validateConfig({ ...ok, capBps: -100 })).toBe(false);
    expect(validateConfig(ok)).toBe(true);
  });

  it('throws on prices, timestamps and ledger times outside i128 / u64', () => {
    expect(() => checkPrice(ok, { price: I128_MAX + 1n, timestamp: NOW }, NOW)).toThrow(RangeError);
    expect(() => checkPrice(ok, { price: 1n, timestamp: -1n }, NOW)).toThrow(RangeError);
    expect(() => checkPrice(ok, { price: 1n, timestamp: NOW }, U64_MAX + 1n)).toThrow(RangeError);
    expect(() => lastprice({ ...ok, mode: 'Fixed', capBps: 0, hardBandBps: 0, lowBandBps: 0, maxAgeSecs: 0n }, null, -1n)).toThrow(RangeError);
    expect(() => checkPrice({ ...ok, windowSecs: 600n }, { price: 1n, timestamp: NOW }, NOW, [{ price: 1n, timestamp: -1n }])).toThrow(RangeError);
    expect(() => blendLoadPrice({ price: 1n, timestamp: -5n }, NOW)).toThrow(RangeError);
    expect(() => adapterPrice(ok, 1n, NOW + 1n, NOW)).toThrow(RangeError);
    expect(() => rawPrice(1n, NOW + 1n, NOW)).toThrow(RangeError);
    expect(() => scaledLimit(1n, -1)).toThrow(RangeError);
  });

  it('still answers at the representable extremes', () => {
    expect(checkPrice(ok, { price: I128_MAX, timestamp: NOW }, NOW)).toEqual({ price: capPrice(ok), timestamp: NOW }); // × BPS overflows → above every band → the cap (D15)
    expect(scaledLimit(I128_MAX, 4_294_967_295)).toBeNull();
    expect(lastprice(ok, { price: 1n, timestamp: 0n }, U64_MAX)).toBeNull(); // stale
  });
});
