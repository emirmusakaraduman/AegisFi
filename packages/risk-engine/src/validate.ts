/**
 * The checks the contracts run on what this engine recommends, so a
 * recommendation that would be rejected on-chain never leaves the engine.
 */
import { ADAPTER_MAX_REF_STEP_BPS, ADAPTER_MIN_REF_INTERVAL_SECS, BLEND_MAX_PRICE_AGE_SECS } from './config.ts';
import type { AdapterAssetConfigOnChain, ReserveConfigOnChain } from './report.ts';

const SCALAR_7 = 10_000_000;

/** Blend v2 `require_valid_reserve_metadata` (pool/src/pool/config.rs, docs/INTERFACES.md §4.2). */
export function reserveConfigErrors(c: ReserveConfigOnChain): string[] {
  const errors: string[] = [];
  if (c.decimals > 18) errors.push('decimals > 18');
  if (c.c_factor > SCALAR_7) errors.push('c_factor > 1');
  if (c.l_factor > SCALAR_7) errors.push('l_factor > 1');
  if (c.util > 9_000_000) errors.push('util > 0.9');
  if (c.max_util > SCALAR_7 || c.max_util <= c.util) errors.push('max_util must be in (util, 1]');
  if (c.r_base >= SCALAR_7 || c.r_base < 1_000) errors.push('r_base must be in [0.0001, 1)');
  if (c.r_one > c.r_two || c.r_two > c.r_three) errors.push('need r_one ≤ r_two ≤ r_three');
  if (c.reactivity > 1_000) errors.push('reactivity > 0.0001');
  for (const k of ['c_factor', 'l_factor', 'util', 'max_util', 'r_base', 'r_one', 'r_two', 'r_three', 'reactivity'] as const) {
    if (!Number.isInteger(c[k]) || c[k] < 0 || c[k] > 0xffff_ffff) errors.push(`${k} must be a u32`);
  }
  if (!/^\d+$/.test(c.supply_cap)) errors.push('supply_cap must be a non-negative integer');
  else if (BigInt(c.supply_cap) >= 2n ** 127n) errors.push('supply_cap does not fit i128');
  return errors;
}

/** AegisFi adapter `validate` (contracts/aegis-adapter/src/lib.rs, docs/INTERFACES.md §15.1). */
export function adapterConfigErrors(c: AdapterAssetConfigOnChain): string[] {
  const errors: string[] = [];
  if (!/^\d+$/.test(c.ref_price) || BigInt(c.ref_price) <= 0n) errors.push('ref_price must be > 0');
  if (!Number.isInteger(c.max_ref_step_bps) || c.max_ref_step_bps < 0 || c.max_ref_step_bps > ADAPTER_MAX_REF_STEP_BPS) {
    errors.push(`max_ref_step_bps must be an integer in [0, ${ADAPTER_MAX_REF_STEP_BPS}]`);
  }
  if (!Number.isInteger(c.min_ref_interval_secs) || c.min_ref_interval_secs < ADAPTER_MIN_REF_INTERVAL_SECS) {
    errors.push(`min_ref_interval_secs must be an integer ≥ ${ADAPTER_MIN_REF_INTERVAL_SECS}`);
  }
  if (c.mode === 'Fixed') {
    if (c.cap_bps !== 0 || c.hard_band_bps !== 0 || c.low_band_bps !== 0 || c.window_secs !== 0 || c.max_age_secs !== 0) {
      errors.push('Fixed mode needs cap_bps, hard_band_bps, low_band_bps, window_secs and max_age_secs = 0');
    }
    return errors;
  }
  if (c.cap_bps > c.hard_band_bps) errors.push('cap_bps must be ≤ hard_band_bps');
  if (!(c.max_age_secs > 0 && c.max_age_secs < BLEND_MAX_PRICE_AGE_SECS)) errors.push('max_age_secs must be in (0, 86400)');
  if (!(Number.isInteger(c.window_secs) && c.window_secs >= 0 && c.window_secs < BLEND_MAX_PRICE_AGE_SECS)) errors.push('window_secs must be an integer in [0, 86400)');
  if (!(Number.isInteger(c.low_band_bps) && c.low_band_bps >= 0 && c.low_band_bps <= 10_000)) errors.push('low_band_bps must be an integer in [0, 10000]');
  for (const k of ['cap_bps', 'hard_band_bps'] as const) {
    if (!Number.isInteger(c[k]) || c[k] < 0 || c[k] > 0xffff_ffff) errors.push(`${k} must be a u32`);
  }
  // ref × (10,000 + band) must fit in i128.
  if (/^\d+$/.test(c.ref_price) && BigInt(c.ref_price) * BigInt(10_000 + c.hard_band_bps) >= 2n ** 127n) errors.push('ref_price × band overflows i128');
  return errors;
}
