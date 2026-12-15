/** The plan: what goes on chain, parsed from a request and identified by a hash. */
import { createHash } from 'node:crypto';
import type { AdapterAssetConfigOnChain, ReserveConfigOnChain } from '@aegisfi/risk-engine';
import { adapterConfigErrors, reserveConfigErrors } from '@aegisfi/risk-engine';
import { USDC_RESERVE_BASE } from '@aegisfi/testnet-scripts';
import { BadRequest } from './errors.ts';
import { asRecord } from './schemas.ts';

/** aegis-adapter `AssetConfig` as JSON. A field an older adapter lacks reads as 0, except
 * min_ref_interval_secs: adapters from before D13 step at most once a day. */
export function adapterFields(o: Record<string, unknown>, mode: 'Guarded' | 'Fixed'): AdapterAssetConfigOnChain {
  const n = (k: string) => Number(o[k] ?? 0);
  return {
    mode,
    ref_price: String(o['ref_price']),
    cap_bps: n('cap_bps'),
    hard_band_bps: n('hard_band_bps'),
    low_band_bps: n('low_band_bps'),
    window_secs: n('window_secs'),
    max_age_secs: n('max_age_secs'),
    max_ref_step_bps: n('max_ref_step_bps'),
    min_ref_interval_secs: Number(o['min_ref_interval_secs'] ?? 86_400),
  };
}

/** The adapter fields a plan and the chain are compared on. */
export const ADAPTER_FIELDS = ['ref_price', 'cap_bps', 'hard_band_bps', 'low_band_bps', 'window_secs', 'max_age_secs', 'max_ref_step_bps', 'min_ref_interval_secs'] as const;

export interface Plan {
  minCollateral: string;
  rwaReserve: ReserveConfigOnChain;
  usdcReserve: ReserveConfigOnChain;
  /** Adapter settings the user chose that differ from what is on chain (needs the multisig). */
  adapter: AdapterAssetConfigOnChain;
}

export function parsePlan(raw: unknown): Plan {
  const r = asRecord(raw);
  const reserve = (v: unknown, label: string): ReserveConfigOnChain => {
    const o = asRecord(v);
    const c: ReserveConfigOnChain = {
      index: 0,
      decimals: Number(o['decimals']),
      c_factor: Number(o['c_factor']),
      l_factor: Number(o['l_factor']),
      util: Number(o['util']),
      max_util: Number(o['max_util']),
      r_base: Number(o['r_base']),
      r_one: Number(o['r_one']),
      r_two: Number(o['r_two']),
      r_three: Number(o['r_three']),
      reactivity: Number(o['reactivity']),
      supply_cap: String(o['supply_cap']),
      enabled: o['enabled'] === true,
    };
    const errors = reserveConfigErrors(c);
    if (!Number.isInteger(c.decimals) || c.decimals < 0) errors.push('decimals must be a whole number');
    if (errors.length > 0) throw new BadRequest(`${label} reserve: ${errors.join(', ')}`);
    return c;
  };
  const rwaReserve = reserve(r['rwaReserve'], 'RWA');
  if (rwaReserve.l_factor !== 0) throw new BadRequest('RWA reserve: l_factor must be 0');
  if (rwaReserve.decimals !== 7) throw new BadRequest(`RWA reserve has ${rwaReserve.decimals} decimals; the testnet RWA (a classic asset) has 7, so supply_cap would be off`);
  const usdcReserve = reserve(r['usdcReserve'], 'USDC');
  for (const f of ['decimals', 'c_factor', 'l_factor', 'r_base', 'r_one', 'r_two', 'r_three', 'reactivity', 'enabled'] as const) {
    if (usdcReserve[f] !== USDC_RESERVE_BASE[f]) throw new BadRequest(`USDC reserve: ${f} must be ${String(USDC_RESERVE_BASE[f])} (fixed testnet base)`);
  }
  if (usdcReserve.supply_cap !== USDC_RESERVE_BASE.supply_cap.toString()) throw new BadRequest('USDC reserve: supply_cap must be the fixed testnet base');
  const minCollateral = String(r['minCollateral'] ?? '');
  if (!/^\d{1,30}$/.test(minCollateral)) throw new BadRequest('minCollateral must be a non-negative integer (oracle decimals)');
  const adapter = adapterFields(asRecord(r['adapter']), 'Guarded');
  const adErrors = adapterConfigErrors(adapter);
  if (adErrors.length > 0) throw new BadRequest(`adapter: ${adErrors.join(', ')}`);
  return { minCollateral, rwaReserve, usdcReserve, adapter };
}

/** JSON with object keys sorted, so equal plans hash equally. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/**
 * Identifies a plan: the browser keys its saved progress by it, so changing a
 * parameter never resumes another plan's half-built pool.
 */
export function planHash(plan: Plan): string {
  return createHash('sha256').update(canonical(plan)).digest('hex');
}

/**
 * The factory salt of this wallet's pool for this plan. Deterministic, so a
 * deploy that went through but whose answer was lost can be found again
 * (`recover`), and a second click cannot make a second pool for the same plan.
 */
export function deploySalt(address: string, plan: Plan): Buffer {
  return createHash('sha256').update(`aegisfi-web-pool|${address}|${planHash(plan)}`).digest();
}

