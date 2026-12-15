/**
 * Screen 4: a Blend v2 pool on TESTNET, set up step by step with the user's
 * wallet as the pool admin (Phase 4's flow, minus what only the project's own
 * keys can do).
 *
 * - Wallet steps: the server builds and simulates the transaction with the
 *   wallet as source; the wallet signs it; the server relays it to testnet.
 *   Nothing is signed on the server for these.
 * - Service steps (opt-in, local requests only): minting BLND:USDC LP for the
 *   backstop from the project's testnet tokens, and the RWA issuer authorizing
 *   the pool on the SAC. A real deployment needs the issuer to do the latter.
 */
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { BASE_FEE, Contract, Keypair, Networks, Transaction, TransactionBuilder, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import type { AdapterAssetConfigOnChain, } from '@aegisfi/risk-engine';
import {
  BACKSTOP_LP,
  BACKSTOP_TAKE_RATE,
  MAX_POSITIONS,
  PoolStatus,
  SCALAR_7,
  addr,
  bytes32,
  i128,
  reserveConfigScVal,
  sep40AssetScVal,
  u32,
  type ReserveConfigInput,
} from '@aegisfi/testnet-scripts';
import { BadRequest } from './errors.ts';
import { describeTransaction, type TxPreview } from './preview.ts';
import { devSignerEnabled, env, servicesEnabled } from './env.ts';
import { asRecord, parseWith, prepareBody, xdrBody } from './schemas.ts';
import { EXPLORER, assertAegisPool, chain, contract, key, stack, type Stack } from './setup-common.ts';
import { adapterFields, deploySalt, parsePlan, type Plan } from './setup-plan.ts';

export * from './setup-common.ts';
export * from './setup-plan.ts';
export * from './setup-fund.ts';
export * from './setup-status.ts';
export * from './setup-recover.ts';
export * from './setup-service.ts';

export const WEB_POOL_NAME = 'AegisFi RWA (web)';

export interface SetupInfo {
  network: 'testnet';
  passphrase: string;
  explorer: string;
  stack: Stack;
  adapterConfig: { rwa: AdapterAssetConfigOnChain | null; usdc: AdapterAssetConfigOnChain | null };
  servicesEnabled: boolean;
  devSigner: string | null;
}

function adapterConfigOf(v: unknown): AdapterAssetConfigOnChain | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const mode = Array.isArray(o['mode']) ? String(o['mode'][0]) : String(o['mode']);
  return adapterFields(o, mode as 'Guarded' | 'Fixed');
}

export async function info(): Promise<SetupInfo> {
  const s = stack();
  const c = chain();
  const [rwa, usdc] = await Promise.all([
    c.view(s.adapter, 'asset_config', sep40AssetScVal({ kind: 'stellar', address: s.rwa.sac })),
    c.view(s.adapter, 'asset_config', sep40AssetScVal({ kind: 'stellar', address: s.usdc })),
  ]);
  return {
    network: 'testnet',
    passphrase: Networks.TESTNET,
    explorer: EXPLORER,
    stack: s,
    adapterConfig: { rwa: adapterConfigOf(rwa), usdc: adapterConfigOf(usdc) },
    servicesEnabled: servicesEnabled(),
    devSigner: devSignerEnabled() ? Keypair.fromSecret(env()['WEB_DEV_SIGNER_SECRET']!).publicKey() : null,
  };
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

export const STEPS = [
  { id: 'fund', title: 'Fund the wallet with testnet XLM (friendbot)', by: 'friendbot' },
  { id: 'deploy', title: 'Deploy the pool (oracle = AegisFi adapter), you as admin', by: 'wallet' },
  { id: 'queue-usdc', title: 'Queue the USDC reserve', by: 'wallet' },
  { id: 'set-usdc', title: 'Set the USDC reserve', by: 'wallet' },
  { id: 'queue-rwa', title: 'Queue the RWA reserve', by: 'wallet' },
  { id: 'set-rwa', title: 'Set the RWA reserve', by: 'wallet' },
  { id: 'fund-lp', title: 'Receive BLND:USDC LP for the backstop', by: 'service' },
  { id: 'deposit', title: 'Deposit the LP into the backstop', by: 'wallet' },
  { id: 'authorize', title: 'Issuer authorizes the pool on the RWA SAC', by: 'service' },
  { id: 'activate', title: 'Activate the pool (set_status(0))', by: 'wallet' },
] as const;
export type StepId = (typeof STEPS)[number]['id'];
export type WalletStep = Extract<(typeof STEPS)[number], { by: 'wallet' }>['id'];

const WALLET_STEPS = new Set<string>(STEPS.filter((s) => s.by === 'wallet').map((s) => s.id));

/** The single operation a wallet step signs. */
export function operationFor(step: WalletStep, s: Stack, address: string, plan: Plan, pool: string | null): { op: xdr.Operation; summary: string } {
  const need = () => contract(pool, 'pool');
  switch (step) {
    case 'deploy':
      return {
        op: new Contract(s.poolFactory).call(
          'deploy',
          addr(address),
          xdr.ScVal.scvString(WEB_POOL_NAME),
          bytes32(deploySalt(address, plan)),
          addr(s.adapter),
          u32(BACKSTOP_TAKE_RATE),
          u32(MAX_POSITIONS),
          i128(BigInt(plan.minCollateral)),
        ),
        summary: `pool_factory.deploy(admin = you, oracle = ${s.adapter.slice(0, 8)}…, min_collateral ${plan.minCollateral})`,
      };
    case 'queue-usdc':
      return { op: new Contract(need()).call('queue_set_reserve', addr(s.usdc), reserveConfigScVal(plan.usdcReserve as unknown as ReserveConfigInput)), summary: 'pool.queue_set_reserve(USDC, config)' };
    case 'set-usdc':
      return { op: new Contract(need()).call('set_reserve', addr(s.usdc)), summary: 'pool.set_reserve(USDC)' };
    case 'queue-rwa':
      return { op: new Contract(need()).call('queue_set_reserve', addr(s.rwa.sac), reserveConfigScVal(plan.rwaReserve as unknown as ReserveConfigInput)), summary: `pool.queue_set_reserve(${s.rwa.code}, config)` };
    case 'set-rwa':
      return { op: new Contract(need()).call('set_reserve', addr(s.rwa.sac)), summary: `pool.set_reserve(${s.rwa.code})` };
    case 'deposit':
      return { op: new Contract(s.backstop).call('deposit', addr(address), addr(need()), i128(BACKSTOP_LP.lp)), summary: `backstop.deposit(you, pool, ${Number(BACKSTOP_LP.lp / SCALAR_7).toLocaleString('en-US')} LP)` };
    case 'activate':
      return { op: new Contract(need()).call('set_status', u32(PoolStatus.AdminActive)), summary: 'pool.set_status(0) (admin active)' };
  }
}


// ---------------------------------------------------------------------------
// Prepared transactions: the relay and the dev signer accept only these
// ---------------------------------------------------------------------------

const PREPARED_TTL_MS = 30 * 60_000;
const PREPARED_MAX = 500;
const preparedTxs = new Map<string, number>();

/**
 * What identifies a transaction this server prepared: source, sequence number
 * and the exact operations (with their Soroban auth). The fee is left out so a
 * wallet that raises it still matches; the signer pays it.
 */
/**
 * A hash of the whole transaction body (source, sequence, time bounds, memo,
 * operations, Soroban resources and footprint) except the fee, which a wallet
 * may raise and the signer pays. Signatures are not part of it.
 */
function preparedKey(tx: Transaction): string {
  const body = xdr.Transaction.fromXDR((tx.tx as xdr.Transaction).toXDR());
  (body as unknown as { fee: number }).fee = 0;
  return createHash('sha256').update(body.toXDR()).digest('hex');
}

/** For tests. */
export function rememberPrepared(tx: Transaction, now: number = Date.now()): void {
  for (const [k, exp] of preparedTxs) if (exp <= now) preparedTxs.delete(k);
  while (preparedTxs.size >= PREPARED_MAX) preparedTxs.delete(preparedTxs.keys().next().value!);
  preparedTxs.set(preparedKey(tx), now + PREPARED_TTL_MS);
}

function wasPrepared(tx: Transaction, now: number = Date.now()): boolean {
  const exp = preparedTxs.get(preparedKey(tx));
  return exp !== undefined && exp > now;
}

function parseTestnetTx(v: unknown): Transaction {
  try {
    const parsed = TransactionBuilder.fromXDR(String(v ?? ''), Networks.TESTNET);
    if (!(parsed instanceof Transaction)) throw new Error('fee bump');
    return parsed;
  } catch {
    throw new BadRequest('xdr must be a testnet transaction');
  }
}

export interface Prepared {
  xdr: string;
  summary: string;
  networkPassphrase: string;
  /** Read back from the prepared transaction itself, for the page to show before signing. */
  preview: TxPreview;
}

/** Build and simulate a wallet step with the wallet as source. */
export async function prepare(raw: unknown): Promise<Prepared> {
  const r = parseWith(prepareBody(WALLET_STEPS), raw);
  const step = r.step as WalletStep;
  const address = r.address;
  const plan = parsePlan(r.plan);
  const s = stack();
  const { op, summary } = operationFor(step, s, address, plan, r.pool ?? null);
  const c = chain();
  // Every step after deploy acts on a pool: only ours, priced by the adapter.
  if (step !== 'deploy') await assertAegisPool(c, s, contract(r.pool, 'pool'));
  let source;
  try {
    source = await c.server.getAccount(address);
  } catch {
    throw new BadRequest('the wallet account does not exist on testnet yet: fund it first');
  }
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET }).addOperation(op).setTimeout(300).build();
  let prepared;
  try {
    prepared = await c.server.prepareTransaction(tx);
  } catch (e) {
    throw new BadRequest(`simulation failed: ${simError(e)}`);
  }
  rememberPrepared(prepared);
  return { xdr: prepared.toXDR(), summary, networkPassphrase: Networks.TESTNET, preview: describeTransaction(prepared, stackLabels(s)) };
}

/** Contract address → name, for the preview. */
function stackLabels(s: Stack): Record<string, string> {
  return { [s.adapter]: 'AegisFi adapter', [s.poolFactory]: 'pool factory', [s.backstop]: 'backstop', [s.comet]: 'BLND:USDC LP', [s.rwa.sac]: s.rwa.code, [s.usdc]: 'USDC', [s.blnd]: 'BLND' };
}

function simError(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  const code = /Error\(Contract, #(\d+)\)/.exec(m)?.[1];
  const hints: Record<string, string> = {
    '1206': 'the backstop threshold is not met (Blend #1206)',
    '1205': 'the pool status cannot change yet (Blend #1205)',
    '1202': 'the reserve is not queued or still locked (Blend #1202)',
  };
  if (code && hints[code]) return hints[code]!;
  // The deterministic salt is taken: this wallet already deployed a pool for this plan.
  if (/ExistingValue|contract already exists|already exists/i.test(m)) return 'a pool for this plan was already deployed from this wallet: use "Find my pool" to recover it';
  return m.split('\n')[0]!.slice(0, 300);
}

/**
 * Relay a signed transaction to testnet and wait for it. Only a testnet
 * transaction this server prepared goes through: this is not an open relay.
 */
export async function submit(raw: unknown): Promise<{ hash: string; value: unknown }> {
  const tx = parseTestnetTx(parseWith(xdrBody, asRecord(raw)).xdr);
  if (tx.signatures.length === 0) throw new BadRequest('the transaction is not signed');
  if (!wasPrepared(tx)) throw new BadRequest('not a transaction this app prepared (or it expired): run the step again');
  return send(tx);
}

async function send(tx: Transaction): Promise<{ hash: string; value: unknown }> {
  const c = chain();
  const sent = await c.server.sendTransaction(tx);
  if (sent.status !== 'PENDING') throw new BadRequest(`testnet rejected the transaction (${sent.status})`);
  for (let i = 0; i < 60; i++) {
    const res = await c.server.getTransaction(sent.hash);
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) return { hash: sent.hash, value: res.returnValue ? jsonSafe(scValToNative(res.returnValue)) : null };
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) throw new BadRequest(`transaction ${sent.hash} failed on testnet`);
    await sleep(1_000);
  }
  throw new BadRequest(`transaction ${sent.hash} not confirmed after 60 s`);
}

function jsonSafe(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x)));
}


/** Dev signer: signs only wallet steps this server prepared with the dev signer as source. */
export function devSign(raw: unknown): { xdr: string } {
  if (!devSignerEnabled()) throw new BadRequest('the dev signer is off');
  const kp = key('WEB_DEV_SIGNER_SECRET');
  const tx = parseTestnetTx(parseWith(xdrBody, asRecord(raw)).xdr);
  if (tx.source !== kp.publicKey()) throw new BadRequest('the dev signer signs only its own transactions');
  if (!wasPrepared(tx)) throw new BadRequest('the dev signer signs only transactions this app prepared');
  tx.sign(kp);
  return { xdr: tx.toXDR() };
}

