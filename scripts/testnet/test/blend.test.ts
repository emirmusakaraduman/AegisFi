import { readFileSync } from 'node:fs';
import { Keypair, Networks, StrKey, scValToNative, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import {
  adapterConfigScVal,
  backstopThresholdMet,
  capPriceOf,
  contractIdFor,
  fmt7,
  healthFactor,
  maxBorrow,
  poolInitMetaScVal,
  requestsScVal,
  reserveConfigErrors,
  reserveConfigScVal,
  reserveLimitsScVal,
  limitOf,
  struct,
  units7,
  type ReserveConfigInput,
} from '../src/blend.ts';

const report = JSON.parse(readFileSync(new URL('../../../packages/risk-engine/examples/ustry-mainnet-report.json', import.meta.url), 'utf8'));
const rwa: ReserveConfigInput = report.recommendations.rwaReserve.config;
// stellar-sdk 17's ScVal is a tagged union; its SEP-51 JSON names each arm.
type MapJson = { map: { key: { symbol: string }; val: Record<string, unknown> }[] };
const json = (v: xdr.ScVal) => JSON.parse(JSON.stringify(v)) as MapJson;
const keys = (v: xdr.ScVal) => json(v).map.map((e) => e.key.symbol);
const field = (v: xdr.ScVal, k: string) => json(v).map.find((e) => e.key.symbol === k)!.val;

describe('contract type encoding', () => {
  it('encodes structs as maps with keys sorted like soroban', () => {
    expect(keys(struct({ b: xdr.ScVal.scvVoid(), a: xdr.ScVal.scvVoid(), r_two: xdr.ScVal.scvVoid(), r_three: xdr.ScVal.scvVoid() }))).toEqual(['a', 'b', 'r_three', 'r_two']);
  });

  it('encodes the risk engine RWA reserve as Blend ReserveConfig', () => {
    const v = reserveConfigScVal(rwa);
    expect(keys(v)).toEqual(['c_factor', 'decimals', 'enabled', 'index', 'l_factor', 'max_util', 'r_base', 'r_one', 'r_three', 'r_two', 'reactivity', 'supply_cap', 'util']);
    const n = scValToNative(v);
    expect(n).toMatchObject({ c_factor: 8_300_000, l_factor: 0, decimals: 7, enabled: true, supply_cap: 680_000_000_000n });
    expect(field(v, 'supply_cap')).toEqual({ i128: '680000000000' });
    expect(field(v, 'c_factor')).toEqual({ u32: 8_300_000 });
    expect(field(v, 'enabled')).toEqual({ bool: true });
  });

  it('encodes pool requests and the adapter AssetConfig', () => {
    const a = StrKey.encodeContract(Buffer.alloc(32, 7));
    expect(scValToNative(requestsScVal([{ request_type: 2, address: a, amount: 5n }]))).toEqual([{ address: a, amount: 5n, request_type: 2 }]);
    const c = adapterConfigScVal({ mode: 'Guarded', ref_price: '107980193809335', cap_bps: 200, hard_band_bps: 2000, max_age_secs: 900 });
    expect(field(c, 'max_age_secs')).toEqual({ u64: '900' });
    expect(field(c, 'mode')).toEqual({ vec: [{ symbol: 'Guarded' }] });
    // Old reports without the D10/D11 fields: window off, no immediate ref steps.
    expect(scValToNative(c)).toEqual({ cap_bps: 200, confirm_secs: 0n, disagree_bps: 0, fallback_secs: 0n, hard_band_bps: 2000, low_band_bps: 0, max_age_secs: 900n, max_ref_step_bps: 0, min_ref_interval_secs: 3600n, mode: ['Guarded'], nav_asset: ['Off'], nav_max_age_secs: 0n, ref_price: 107980193809335n, window_secs: 0n });
    const d11 = adapterConfigScVal({ mode: 'Guarded', ref_price: 108n, cap_bps: 200, hard_band_bps: 2000, low_band_bps: 1000, window_secs: 3600, max_age_secs: 900, max_ref_step_bps: 150 });
    // soroban-sdk writes struct fields sorted by name.
    expect(keys(d11)).toEqual(['cap_bps', 'confirm_secs', 'disagree_bps', 'fallback_secs', 'hard_band_bps', 'low_band_bps', 'max_age_secs', 'max_ref_step_bps', 'min_ref_interval_secs', 'mode', 'nav_asset', 'nav_max_age_secs', 'ref_price', 'window_secs']);
    // D17: NavAsset::Feed(Asset::Stellar(..)) and the three NAV fields.
    const d17 = adapterConfigScVal({ mode: 'Guarded', ref_price: 108n, cap_bps: 200, hard_band_bps: 2000, max_age_secs: 900, nav: { asset: { kind: 'stellar', address: a }, disagree_bps: 300, confirm_secs: 3300, nav_max_age_secs: 46_800 } });
    expect(scValToNative(d17)).toMatchObject({ nav_asset: ['Feed', ['Stellar', a]], disagree_bps: 300, confirm_secs: 3300n, nav_max_age_secs: 46_800n });
    expect(field(d11, 'window_secs')).toEqual({ u64: '3600' });
    expect(field(d11, 'low_band_bps')).toEqual({ u32: 1000 });
    const m = poolInitMetaScVal({ backstop: a, blndId: a, poolHashHex: 'ab'.repeat(32) });
    expect(keys(m)).toEqual(['backstop', 'blnd_id', 'pool_hash']);
  });
});

describe('Blend checks', () => {
  it('the risk engine configs pass Blend validation; broken ones do not', () => {
    expect(reserveConfigErrors(rwa)).toEqual([]);
    expect(reserveConfigErrors({ ...rwa, util: 9_500_000 })).toContain('util > 0.9');
    expect(reserveConfigErrors({ ...rwa, max_util: rwa.util })).toContain('max_util must be in (util, 1]');
    expect(reserveConfigErrors({ ...rwa, r_base: 999 })).toContain('r_base must be in [0.0001, 1)');
    expect(reserveConfigErrors({ ...rwa, r_two: 1, r_one: 2 })).toContain('r_one <= r_two <= r_three');
  });

  it('backstop threshold is blnd^4 × usdc >= 1e25 in whole tokens', () => {
    // 100k^5 = 1e25: exactly at the threshold with 100,000 BLND and 100,000 USDC.
    expect(backstopThresholdMet(units7(100_000), units7(100_000))).toBe(true);
    expect(backstopThresholdMet(units7(100_000), units7('99999.9999999'))).toBe(false);
    // blend-utils' setup: ~500,010 BLND + ~12,500 USDC.
    expect(backstopThresholdMet(units7(500_010), units7(12_500))).toBe(true);
    expect(backstopThresholdMet(units7(1_000), units7(25))).toBe(false);
  });

  it('health factor of the demo position, exact', () => {
    const demo = { collateralUnderlying: units7(10_000), collateralPrice: 107980193809335n, cFactor: 8_100_000, liabilityUnderlying: units7(5_000), liabilityPrice: 10n ** 14n, lFactor: 10_000_000 };
    // 10,000 × 1.07980193809335 × 0.81 / 5,000 = 1.74927913971...
    expect(healthFactor(demo)).toBe(17_492_791n);
    expect(() => healthFactor({ ...demo, lFactor: 0 })).toThrow(/l_factor 0/);
    expect(() => healthFactor({ ...demo, liabilityUnderlying: 0n })).toThrow(/no liability/);
    expect(() => healthFactor({ ...demo, collateralPrice: 0n })).toThrow(/> 0/);
    // Huge values stay exact (Number would lose digits here).
    expect(healthFactor({ ...demo, collateralUnderlying: 10n ** 30n, liabilityUnderlying: 10n ** 30n })).toBe(8_746_395n);
  });

  it('cap price and B_max match the adapter and the brief', () => {
    expect(capPriceOf(107980193809335n, 200)).toBe(110139797685521n);
    expect(capPriceOf(105n * 10n ** 12n, 200)).toBe(1071n * 10n ** 11n); // 1.05 → 1.071
    expect(() => capPriceOf(0n, 200)).toThrow();
    // YieldBlox numbers: 13,003 × 1.071 × 0.80 = 11,140.9704 USDC.
    expect(maxBorrow({ supplyCap: units7(13_003), capPrice: 1071n * 10n ** 11n, cFactor: 8_000_000, debtPrice: 10n ** 14n, debtLFactor: 10_000_000 })).toBe(units7('11140.9704'));
    // An earlier USTRY recommendation: 250,000 × cap price × 0.81.
    expect(fmt7(maxBorrow({ supplyCap: units7(250_000), capPrice: 110139797685521n, cFactor: 8_100_000, debtPrice: 10n ** 14n, debtLFactor: 10_000_000 }))).toBe('223033.0903131');
    // A cheaper debt asset raises B_max; l_factor < 1 lowers it.
    const base = { supplyCap: units7(100), capPrice: 10n ** 14n, cFactor: 10_000_000, debtPrice: 10n ** 14n, debtLFactor: 10_000_000 };
    expect(maxBorrow({ ...base, debtPrice: 5n * 10n ** 13n })).toBe(units7(200));
    expect(maxBorrow({ ...base, debtLFactor: 5_000_000 })).toBe(units7(50));
    expect(() => maxBorrow({ ...base, debtPrice: 0n })).toThrow();
  });
});

describe('helpers', () => {
  it('derives contract IDs deterministically per deployer, salt and network', () => {
    const d = Keypair.random().publicKey();
    const salt = Buffer.alloc(32, 1);
    const id = contractIdFor(d, salt, Networks.TESTNET);
    expect(StrKey.isValidContract(id)).toBe(true);
    expect(contractIdFor(d, salt, Networks.TESTNET)).toBe(id);
    expect(contractIdFor(d, Buffer.alloc(32, 2), Networks.TESTNET)).not.toBe(id);
    expect(contractIdFor(d, salt, Networks.PUBLIC)).not.toBe(id);
  });

  it('converts 7-decimal amounts exactly', () => {
    expect(units7('12.5')).toBe(125_000_000n);
    expect(units7(500_100)).toBe(5_001_000_000_000n);
    expect(fmt7(125_000_000n)).toBe('12.5');
    expect(fmt7(-1n)).toBe('-0.0000001');
    expect(() => units7('1.123456789')).toThrow(/bad/);
  });
});

describe('pool guard reserve limits (D18)', () => {
  it('encodes Map<Address, ReserveLimit> sorted by contract id, with struct fields by name', () => {
    const a = StrKey.encodeContract(Buffer.alloc(32, 0xee));
    const b = StrKey.encodeContract(Buffer.alloc(32, 0x01));
    const v = reserveLimitsScVal({ [a]: { max_c_factor: 1, max_l_factor: 0, max_supply_cap: 5n }, [b]: { max_c_factor: 2, max_l_factor: 3, max_supply_cap: 7n } });
    const native = scValToNative(v) as Record<string, unknown>;
    expect(Object.keys(native)).toEqual([b, a]);
    expect(native[a]).toEqual({ max_c_factor: 1, max_l_factor: 0, max_supply_cap: 5n });
    expect(() => reserveLimitsScVal({ GABC: { max_c_factor: 1, max_l_factor: 0, max_supply_cap: 1n } })).toThrow(/not a contract/);
  });

  it('limitOf pins a reserve to its current c_factor, l_factor and supply_cap', () => {
    expect(limitOf({ index: 0, decimals: 7, c_factor: 8_300_000, l_factor: 0, util: 1, max_util: 2, r_base: 1000, r_one: 0, r_two: 0, r_three: 0, reactivity: 0, supply_cap: '680000000000', enabled: true })).toEqual({
      max_c_factor: 8_300_000,
      max_l_factor: 0,
      max_supply_cap: 680_000_000_000n,
    });
  });
});
