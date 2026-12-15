/**
 * What each wallet step should be (the page's side of lib/verify-tx.ts). No Stellar SDK here:
 * the page builds these cheaply, and only the verifier, loaded when a signature is due, reads the XDR.
 */
import type { ReserveConfigOnChain } from '@aegisfi/risk-engine';

/** One expected argument of the contract call. */
export type ArgSpec =
  | { kind: 'any' }
  /** Compared as text: addresses, numbers, bigints, strings. */
  | { kind: 'eq'; value: string | number | bigint | boolean }
  /** A byte string of this length (a salt). */
  | { kind: 'bytes'; length: number }
  /** A string of any content. */
  | { kind: 'string' }
  /** A struct: exactly these fields, each compared as text. */
  | { kind: 'struct'; fields: Record<string, string | number | bigint | boolean> };

export interface ExpectedTx {
  /** The network the wallet will be told to sign for, and the one the server says it built for. */
  networkPassphrase: string;
  /** The connected wallet's account: the transaction's source. */
  source: string;
  contract: string;
  fn: string;
  args: readonly ArgSpec[];
}


/** What the deploy flow knows, from `/api/setup/info`, the plan and the saved progress. */
export interface SetupContext {
  networkPassphrase: string;
  address: string;
  stack: { adapter: string; poolFactory: string; backstop: string; rwa: { sac: string }; usdc: string };
  plan: { minCollateral: string; rwaReserve: ReserveConfigOnChain; usdcReserve: ReserveConfigOnChain };
  pool: string | null;
}

const reserveFields = (c: ReserveConfigOnChain): Record<string, string | number | bigint | boolean> => ({
  c_factor: c.c_factor,
  decimals: c.decimals,
  enabled: c.enabled,
  index: 0,
  l_factor: c.l_factor,
  max_util: c.max_util,
  r_base: c.r_base,
  r_one: c.r_one,
  r_three: c.r_three,
  r_two: c.r_two,
  reactivity: c.reactivity,
  supply_cap: c.supply_cap,
  util: c.util,
});

/** The LP amount the backstop deposit moves (BACKSTOP_LP.lp in the testnet scripts: 50,001 tokens, 7 decimals). */
export const BACKSTOP_DEPOSIT_LP = 500_010_000_000n;

/** The expected transaction of a wallet step, or null for a step the wallet does not sign. */
export function expectedSetupTx(step: string, c: SetupContext): ExpectedTx | null {
  const base = { networkPassphrase: c.networkPassphrase, source: c.address };
  const pool = c.pool;
  const onPool = (fn: string, args: ArgSpec[]): ExpectedTx | null => (pool ? { ...base, contract: pool, fn, args } : null);
  switch (step) {
    case 'deploy':
      return {
        ...base,
        contract: c.stack.poolFactory,
        fn: 'deploy',
        args: [{ kind: 'eq', value: c.address }, { kind: 'string' }, { kind: 'bytes', length: 32 }, { kind: 'eq', value: c.stack.adapter }, { kind: 'any' }, { kind: 'any' }, { kind: 'eq', value: BigInt(c.plan.minCollateral) }],
      };
    case 'queue-usdc':
      return onPool('queue_set_reserve', [{ kind: 'eq', value: c.stack.usdc }, { kind: 'struct', fields: reserveFields(c.plan.usdcReserve) }]);
    case 'set-usdc':
      return onPool('set_reserve', [{ kind: 'eq', value: c.stack.usdc }]);
    case 'queue-rwa':
      return onPool('queue_set_reserve', [{ kind: 'eq', value: c.stack.rwa.sac }, { kind: 'struct', fields: reserveFields(c.plan.rwaReserve) }]);
    case 'set-rwa':
      return onPool('set_reserve', [{ kind: 'eq', value: c.stack.rwa.sac }]);
    case 'deposit':
      return pool ? { ...base, contract: c.stack.backstop, fn: 'deposit', args: [{ kind: 'eq', value: c.address }, { kind: 'eq', value: pool }, { kind: 'eq', value: BACKSTOP_DEPOSIT_LP }] } : null;
    case 'activate':
      return onPool('set_status', [{ kind: 'eq', value: 0 }]);
    default:
      return null;
  }
}

/** The guard page's steps: `GuardView.addresses` and the connected wallet. */
export function expectedGuardTx(step: string, a: { guard: string; pool: string }, address: string, networkPassphrase: string): ExpectedTx | null {
  const base = { networkPassphrase, source: address };
  switch (step) {
    case 'apply':
      return { ...base, contract: a.guard, fn: 'apply_pool_admin', args: [] };
    case 'cancel':
      return { ...base, contract: a.guard, fn: 'cancel_pool_admin', args: [{ kind: 'eq', value: address }] };
    case 'accept-pool':
      return { ...base, contract: a.pool, fn: 'accept_admin', args: [] };
    case 'accept-guard':
      return { ...base, contract: a.guard, fn: 'accept_admin', args: [] };
    default:
      return null;
  }
}
