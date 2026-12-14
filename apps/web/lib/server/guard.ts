/**
 * The pool-guard's admin handover (D16), as the "Admin handover" page shows it.
 *
 * Reads the guarded pool's guard from `artifacts/deployment.json` and its live
 * state (admin, pending admin, queued pool admin move, guardian). The wallet
 * can sign the steps that are not the multisig's: `apply_pool_admin` (anyone,
 * after the 7-day delay), `cancel_pool_admin` (admin or guardian), the pool's
 * `accept_admin` (the proposed admin) and the guard's own `accept_admin`. Queuing
 * a move is the 2-of-3 multisig's job (`multisig-admin.ts`), never the web's.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BASE_FEE, Contract, Networks, StrKey, TransactionBuilder, type xdr } from '@stellar/stellar-sdk';
import { addr } from '@aegisfi/testnet-scripts';
import { BadRequest } from './analysis.ts';
import { repoRoot } from './env.ts';
import { describeTransaction } from './preview.ts';
import { EXPLORER, chain, rememberPrepared, type Prepared } from './setup.ts';

/** The guard's own constants (contracts/pool-guard/src/lib.rs). */
export const POOL_ADMIN_DELAY_SECS = 7 * 86_400;
export const GRACE_SECS = 7 * 86_400;

export interface GuardAddresses {
  guard: string;
  pool: string;
  adapter: string;
  multisig: string | null;
}

export interface GuardView {
  network: 'testnet';
  explorer: string;
  addresses: GuardAddresses;
  admin: string;
  guardian: string;
  /** The guard's own admin handover (`set_admin`): proposed, not yet accepted. */
  pendingAdmin: string | null;
  /** A pool admin move waiting out its delay (`queue_pool_admin`). */
  queuedPoolAdmin: { address: string; eta: number } | null;
  delaySecs: number;
  graceSecs: number;
  readAt: number;
}

export { queuePhase, type GuardPhase } from '../guard-phase.ts';

/** The contract addresses from artifacts/deployment.json, the one source (CLAUDE.md). */
export function guardAddresses(): GuardAddresses {
  let raw: { contracts?: Record<string, { id?: string }>; accounts?: Record<string, { id?: string }> };
  try {
    raw = JSON.parse(readFileSync(join(repoRoot(), 'artifacts', 'deployment.json'), 'utf8')) as typeof raw;
  } catch (e) {
    throw new BadRequest(`artifacts/deployment.json cannot be read (${e instanceof Error ? e.message : String(e)})`);
  }
  const c = (k: string) => {
    const id = raw.contracts?.[k]?.id;
    if (typeof id !== 'string' || !StrKey.isValidContract(id)) throw new BadRequest(`artifacts/deployment.json has no valid contracts.${k}.id`);
    return id;
  };
  const m = raw.accounts?.['adapterAdminMultisig']?.id;
  return { guard: c('poolGuard'), pool: c('guardedPool'), adapter: c('aegisAdapter'), multisig: typeof m === 'string' && StrKey.isValidEd25519PublicKey(m) ? m : null };
}

function queued(v: unknown): GuardView['queuedPoolAdmin'] {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  return { address: String(o['address']), eta: Number(o['eta']) };
}

export async function guardView(): Promise<GuardView> {
  const a = guardAddresses();
  const c = chain();
  let admin: unknown, guardian: unknown, pending: unknown, q: unknown;
  try {
    [admin, guardian, pending, q] = await Promise.all([c.view(a.guard, 'admin'), c.view(a.guard, 'guardian'), c.view(a.guard, 'pending_admin'), c.view(a.guard, 'queued_pool_admin')]);
  } catch (e) {
    throw new BadRequest(`the pool guard cannot be read on testnet: ${e instanceof Error ? e.message.split('\n')[0]!.slice(0, 200) : String(e)}`);
  }
  return {
    network: 'testnet',
    explorer: EXPLORER,
    addresses: a,
    admin: String(admin),
    guardian: String(guardian),
    pendingAdmin: pending ? String(pending) : null,
    queuedPoolAdmin: queued(q),
    delaySecs: POOL_ADMIN_DELAY_SECS,
    graceSecs: GRACE_SECS,
    readAt: Math.floor(Date.now() / 1000),
  };
}

export const GUARD_STEPS = ['apply', 'cancel', 'accept-pool', 'accept-guard'] as const;
export type GuardStep = (typeof GUARD_STEPS)[number];

/** The single operation a wallet signs for a step. Nothing here queues or proposes: that is the multisig's. */
export function guardOperation(step: GuardStep, a: GuardAddresses, wallet: string): { op: xdr.Operation; summary: string } {
  switch (step) {
    case 'apply':
      return { op: new Contract(a.guard).call('apply_pool_admin'), summary: 'pool-guard.apply_pool_admin(): propose the queued admin to the pool' };
    case 'cancel':
      return { op: new Contract(a.guard).call('cancel_pool_admin', addr(wallet)), summary: 'pool-guard.cancel_pool_admin(you): drop the queued pool admin move' };
    case 'accept-pool':
      return { op: new Contract(a.pool).call('accept_admin'), summary: 'pool.accept_admin(): you become the pool admin' };
    case 'accept-guard':
      return { op: new Contract(a.guard).call('accept_admin'), summary: "pool-guard.accept_admin(): you become the guard's admin" };
  }
}

/** Build and simulate a guard step with the wallet as source. Simulation is the check: the contract refuses what is not allowed. */
export async function guardPrepare(raw: unknown): Promise<Prepared> {
  const r = (raw ?? {}) as Record<string, unknown>;
  const step = String(r['step']) as GuardStep;
  if (!(GUARD_STEPS as readonly string[]).includes(step)) throw new BadRequest(`unknown guard step ${String(r['step'])}`);
  const wallet = r['address'];
  if (typeof wallet !== 'string' || !StrKey.isValidEd25519PublicKey(wallet)) throw new BadRequest('address must be a Stellar account (G...)');
  const a = guardAddresses();
  const { op, summary } = guardOperation(step, a, wallet);
  const c = chain();
  let source;
  try {
    source = await c.server.getAccount(wallet);
  } catch {
    throw new BadRequest('the wallet account does not exist on testnet yet: fund it first');
  }
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET }).addOperation(op).setTimeout(300).build();
  let prepared;
  try {
    prepared = await c.server.prepareTransaction(tx);
  } catch (e) {
    throw new BadRequest(`simulation failed: ${guardSimError(e)}`);
  }
  rememberPrepared(prepared);
  return { xdr: prepared.toXDR(), summary, networkPassphrase: Networks.TESTNET, preview: describeTransaction(prepared, { [a.guard]: 'pool-guard', [a.pool]: 'guarded pool', [a.adapter]: 'AegisFi adapter' }) };
}

/** pool-guard `GuardError` codes (contracts/pool-guard/src/lib.rs) as sentences. */
export function guardSimError(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  const code = /Error\(Contract, #(\d+)\)/.exec(m)?.[1];
  const hints: Record<string, string> = {
    '1': 'only the guard admin or the guardian can do this',
    '2': 'no admin handover is proposed',
    '4': 'nothing is queued',
    '5': 'the 7-day delay has not passed yet',
    '6': 'the queued move or proposal expired (more than 7 days after it was due); the admin has to queue it again',
  };
  if (code && hints[code]) return hints[code]!;
  return m.split('\n')[0]!.slice(0, 300);
}
