/**
 * Pool parameters the risk engine does not produce, shared by the Phase 4
 * setup script and the web app's wallet flow (Phase 6).
 */
import { units7 } from './blend.ts';

export const POOL_NAME = 'AegisFi RWA';
/** Not a risk-engine output: blend-utils' testnet value (10% of interest to the backstop). */
export const BACKSTOP_TAKE_RATE = 1_000_000;
/** One collateral and one liability per user here; 4 leaves room. Blend allows 2..60. */
export const MAX_POSITIONS = 4;

/**
 * USDC reserve fields the risk engine does not set (it gives only util and
 * max_util for the debt reserve). l_factor = 1 so that
 * B_max = supply_cap × p_cap × c_factor × l_factor / p_usdc is exactly the
 * brief's supply_cap × p_cap × c_factor. Rates are blend-utils' testnet USDC.
 */
export const USDC_RESERVE_BASE = {
  decimals: 7,
  c_factor: 9_500_000,
  l_factor: 10_000_000,
  r_base: 5_000,
  r_one: 300_000,
  r_two: 1_000_000,
  r_three: 10_000_000,
  reactivity: 20,
  supply_cap: units7('100000000'),
  enabled: true,
};

/** blend-utils backstop-pool-setup: 50,001 LP for at most 500,100 BLND + 12,501 USDC. */
export const BACKSTOP_LP = { lp: units7(50_001), maxIn: [units7(500_100), units7(12_501)] };
