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
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Asset, BASE_FEE, Contract, Keypair, Networks, StrKey, Transaction, TransactionBuilder, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import type { AdapterAssetConfigOnChain, ReserveConfigOnChain } from '@aegisfi/risk-engine';
import { adapterConfigErrors, reserveConfigErrors } from '@aegisfi/risk-engine';
import {
  BACKSTOP_LP,
  BACKSTOP_TAKE_RATE,
  MAX_POSITIONS,
  PoolStatus,
  SCALAR_7,
  Soroban,
  USDC_RESERVE_BASE,
  addr,
  backstopThresholdMet,
  bytes32,
  i128,
  readState,
  reserveConfigScVal,
  sep40AssetScVal,
  testnetSettings,
  u32,
  type ReserveConfigInput,
} from '@aegisfi/testnet-scripts';
import { BadRequest } from './analysis.ts';
import { describeTransaction, type TxPreview } from './preview.ts';
import { devSignerEnabled, env, repoRoot, servicesEnabled } from './env.ts';

export const WEB_POOL_NAME = 'AegisFi RWA (web)';
export const EXPLORER = 'https://stellar.expert/explorer/testnet';

export interface Stack {
  adapter: string;
  poolFactory: string;
  backstop: string;
  comet: string;
  rwa: { code: string; sac: string; issuer: string };
  usdc: string;
  blnd: string;
}

let soroban: Soroban | null = null;
export function chain(): Soroban {
  // A hosted copy has no .env: the public testnet endpoints are the defaults for reads. Anything set
  // explicitly wins, and `testnetSettings` still refuses a network other than testnet.
  soroban ??= new Soroban(
    testnetSettings({
      STELLAR_NETWORK: 'testnet',
      NETWORK_PASSPHRASE: Networks.TESTNET,
      RPC_URL: 'https://soroban-testnet.stellar.org',
      FRIENDBOT_URL: 'https://friendbot.stellar.org',
      ...env(),
    }),
  );
  return soroban;
}

/** The Phase 4 Blend stack and RWA (scripts/testnet/deployments/testnet.local.json + .env). */
export function stack(): Stack {
  try {
    return readStack();
  } catch (e) {
    // A hosted copy has no testnet stack (no .env, no deployments file): say so instead of a 500.
    throw new BadRequest(
      `The deploy flow needs this project's own testnet stack, which is not set up on this server (${e instanceof Error ? e.message : String(e)}). Run the app locally and follow the README to deploy.`,
    );
  }
}

function readStack(): Stack {
  const vars = env();
  testnetSettings(vars);
  const state = readState(join(repoRoot(), 'scripts', 'testnet', 'deployments', 'testnet.local.json'), false);
  const need = (k: string) => {
    const v = state[k];
    if (typeof v !== 'string' || !StrKey.isValidContract(v)) throw new Error(`Phase 4 state has no ${k}: run pnpm setup:pool first`);
    return v;
  };
  const issuerSecret = vars['RWA_ISSUER_SECRET'] ?? '';
  if (!/^S[A-Z2-7]{55}$/.test(issuerSecret)) throw new Error('RWA_ISSUER_SECRET is not set');
  const adapter = vars['AEGIS_ADAPTER_ID'] ?? '';
  if (!StrKey.isValidContract(adapter)) throw new Error('AEGIS_ADAPTER_ID is not set');
  return {
    adapter,
    poolFactory: need('poolFactory'),
    backstop: need('backstop'),
    comet: need('comet'),
    rwa: { code: vars['RWA_ASSET_CODE'] || 'AEGRWA', sac: need('rwaSac'), issuer: Keypair.fromSecret(issuerSecret).publicKey() },
    usdc: need('usdc'),
    blnd: need('blnd'),
  };
}

export interface SetupInfo {
  network: 'testnet';
  passphrase: string;
  explorer: string;
  stack: Stack;
  adapterConfig: { rwa: AdapterAssetConfigOnChain | null; usdc: AdapterAssetConfigOnChain | null };
  servicesEnabled: boolean;
  devSigner: string | null;
}

/** aegis-adapter `AssetConfig` as JSON. A field an older adapter lacks reads as 0, except
 * min_ref_interval_secs: adapters from before D13 step at most once a day. */
function adapterFields(o: Record<string, unknown>, mode: 'Guarded' | 'Fixed'): AdapterAssetConfigOnChain {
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

function adapterConfigOf(v: unknown): AdapterAssetConfigOnChain | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const mode = Array.isArray(o['mode']) ? String(o['mode'][0]) : String(o['mode']);
  return adapterFields(o, mode as 'Guarded' | 'Fixed');
}

/** The adapter fields a plan and the chain are compared on. */
export const ADAPTER_FIELDS = ['ref_price', 'cap_bps', 'hard_band_bps', 'low_band_bps', 'window_secs', 'max_age_secs', 'max_ref_step_bps', 'min_ref_interval_secs'] as const;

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
// The plan: what goes on chain
// ---------------------------------------------------------------------------

export interface Plan {
  minCollateral: string;
  rwaReserve: ReserveConfigOnChain;
  usdcReserve: ReserveConfigOnChain;
  /** Adapter settings the user chose that differ from what is on chain (needs the multisig). */
  adapter: AdapterAssetConfigOnChain;
}

export function parsePlan(raw: unknown): Plan {
  const r = (raw ?? {}) as Record<string, unknown>;
  const reserve = (v: unknown, label: string): ReserveConfigOnChain => {
    const o = (v ?? {}) as Record<string, unknown>;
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
  const adapter = adapterFields((r['adapter'] ?? {}) as Record<string, unknown>, 'Guarded');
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

function account(a: unknown): string {
  if (typeof a !== 'string' || !StrKey.isValidEd25519PublicKey(a)) throw new BadRequest('address must be a Stellar account (G...)');
  return a;
}
function contract(a: unknown, what: string): string {
  if (typeof a !== 'string' || !StrKey.isValidContract(a)) throw new BadRequest(`${what} must be a contract address (C...)`);
  return a;
}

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
  const r = (raw ?? {}) as Record<string, unknown>;
  const step = String(r['step']);
  if (!WALLET_STEPS.has(step)) throw new BadRequest(`unknown wallet step ${step}`);
  const address = account(r['address']);
  const plan = parsePlan(r['plan']);
  const s = stack();
  const { op, summary } = operationFor(step as WalletStep, s, address, plan, (r['pool'] as string | undefined) ?? null);
  const c = chain();
  // Every step after deploy acts on a pool: only ours, priced by the adapter.
  if (step !== 'deploy') await assertAegisPool(c, s, contract(r['pool'], 'pool'));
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
  const tx = parseTestnetTx((raw as Record<string, unknown> | null)?.['xdr']);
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

// ---------------------------------------------------------------------------
// Friendbot, services, dev signer
// ---------------------------------------------------------------------------

export async function fund(raw: unknown): Promise<{ funded: boolean }> {
  const address = account((raw as Record<string, unknown> | null)?.['address']);
  const c = chain();
  try {
    await c.server.getAccount(address);
    return { funded: false };
  } catch {
    // not on the network yet
  }
  const url = env()['FRIENDBOT_URL'];
  if (!url) throw new Error('FRIENDBOT_URL is not set');
  const res = await fetch(`${url}?addr=${encodeURIComponent(address)}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new BadRequest(`friendbot returned HTTP ${res.status}`);
  return { funded: true };
}

function key(name: string): Keypair {
  const s = env()[name] ?? '';
  if (!/^S[A-Z2-7]{55}$/.test(s)) throw new Error(`${name} is not set`);
  return Keypair.fromSecret(s);
}

/** Service: give the wallet BACKSTOP_LP of BLND:USDC LP, unless it already holds that much. */
export async function serviceFundLp(raw: unknown): Promise<{ hashes: string[]; lp: string }> {
  if (!servicesEnabled()) throw new BadRequest('testnet services are off (AEGIS_WEB_TESTNET_SERVICES=1)');
  const to = account((raw as Record<string, unknown> | null)?.['address']);
  const s = stack();
  const c = chain();
  const held = BigInt(String(await c.view(s.comet, 'balance', addr(to))));
  if (held >= BACKSTOP_LP.lp) return { hashes: [], lp: held.toString() };
  const admin = key('ADMIN_SECRET');
  const whale = key('WHALE_SECRET');
  const blnd = new Asset('BLND', admin.publicKey());
  const usdc = new Asset('USDC', admin.publicKey());
  if (blnd.contractId(Networks.TESTNET) !== s.blnd || usdc.contractId(Networks.TESTNET) !== s.usdc) throw new Error('ADMIN_SECRET is not the issuer of the Phase 4 BLND/USDC');
  const hashes: string[] = [];
  const whaleLp = BigInt(String(await c.view(s.comet, 'balance', addr(whale.publicKey()))));
  if (whaleLp < BACKSTOP_LP.lp) {
    hashes.push((await c.invoke(admin, s.blnd, 'mint', [addr(whale.publicKey()), i128(BACKSTOP_LP.maxIn[0]!)], 'mint BLND')).hash);
    hashes.push((await c.invoke(admin, s.usdc, 'mint', [addr(whale.publicKey()), i128(BACKSTOP_LP.maxIn[1]!)], 'mint USDC')).hash);
    hashes.push((await c.invoke(whale, s.comet, 'join_pool', [i128(BACKSTOP_LP.lp), xdr.ScVal.scvVec(BACKSTOP_LP.maxIn.map((v) => i128(v))), addr(whale.publicKey())], 'comet join_pool')).hash);
  }
  hashes.push((await c.invoke(whale, s.comet, 'transfer', [addr(whale.publicKey()), addr(to), i128(BACKSTOP_LP.lp - held)], 'LP transfer')).hash);
  return { hashes, lp: String(await c.view(s.comet, 'balance', addr(to))) };
}

/**
 * Service: the RWA issuer (SAC admin) authorizes the pool, so the AUTH_REQUIRED
 * token can enter it. Only pools made by our factory whose oracle is the adapter.
 */
export async function serviceAuthorize(raw: unknown): Promise<{ hash: string | null }> {
  if (!servicesEnabled()) throw new BadRequest('testnet services are off (AEGIS_WEB_TESTNET_SERVICES=1)');
  const pool = contract((raw as Record<string, unknown> | null)?.['pool'], 'pool');
  const s = stack();
  const c = chain();
  await assertAegisPool(c, s, pool);
  if ((await c.view(s.rwa.sac, 'authorized', addr(pool))) === true) return { hash: null };
  const issuer = key('RWA_ISSUER_SECRET');
  if (issuer.publicKey() !== s.rwa.issuer) throw new Error('RWA_ISSUER_SECRET changed');
  const { hash } = await c.invoke(issuer, s.rwa.sac, 'set_authorized', [addr(pool), xdr.ScVal.scvBool(true)], 'set_authorized pool');
  return { hash };
}

/** The pool was made by the AegisFi testnet factory and its oracle is the adapter. */
async function assertAegisPool(c: Soroban, s: Stack, pool: string): Promise<void> {
  if ((await c.view(s.poolFactory, 'is_pool', addr(pool))) !== true) throw new BadRequest('not a pool made by the AegisFi testnet factory');
  const config = (await c.view(pool, 'get_config')) as { oracle: string };
  if (config.oracle !== s.adapter) throw new BadRequest('the pool does not use the AegisFi adapter as its oracle');
}

/** Dev signer: signs only wallet steps this server prepared with the dev signer as source. */
export function devSign(raw: unknown): { xdr: string } {
  if (!devSignerEnabled()) throw new BadRequest('the dev signer is off');
  const kp = key('WEB_DEV_SIGNER_SECRET');
  const tx = parseTestnetTx((raw as Record<string, unknown> | null)?.['xdr']);
  if (tx.source !== kp.publicKey()) throw new BadRequest('the dev signer signs only its own transactions');
  if (!wasPrepared(tx)) throw new BadRequest('the dev signer signs only transactions this app prepared');
  tx.sign(kp);
  return { xdr: tx.toXDR() };
}

// ---------------------------------------------------------------------------
// Status: what is on chain
// ---------------------------------------------------------------------------

export interface PoolStatusView {
  account: { exists: boolean; xlm: string | null; lp: string | null };
  pool: null | {
    id: string;
    status: number;
    oracleIsAdapter: boolean;
    minCollateral: string;
    reserves: { asset: string; label: string; c_factor: number; l_factor: number; util: number; max_util: number; supply_cap: string; matchesPlan: boolean }[];
    backstop: { lp: string; blnd: string; usdc: string; thresholdMet: boolean };
    rwaAuthorized: boolean;
  };
}

export async function status(raw: unknown): Promise<PoolStatusView> {
  const r = (raw ?? {}) as Record<string, unknown>;
  const s = stack();
  const c = chain();
  const out: PoolStatusView = { account: { exists: false, xlm: null, lp: null }, pool: null };
  if (r['address']) {
    const address = account(r['address']);
    try {
      const acc = await c.server.getAccount(address);
      out.account.exists = Boolean(acc);
      const horizon = (env()['HORIZON_URL'] ?? 'https://horizon-testnet.stellar.org').replace(/\/+$/, '');
      const res = await fetch(`${horizon}/accounts/${address}`, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) {
        const body = (await res.json()) as { balances?: { asset_type: string; balance: string }[] };
        out.account.xlm = body.balances?.find((b) => b.asset_type === 'native')?.balance ?? null;
      }
      out.account.lp = String(await c.view(s.comet, 'balance', addr(address)));
    } catch {
      // account not funded yet
    }
  }
  if (r['pool']) {
    const pool = contract(r['pool'], 'pool');
    const plan = r['plan'] ? parsePlan(r['plan']) : null;
    const config = (await c.view(pool, 'get_config')) as { oracle: string; status: number; min_collateral: bigint };
    const list = (await c.view(pool, 'get_reserve_list')) as string[];
    if (!Array.isArray(list) || list.length > 64) throw new BadRequest('not a Blend pool');
    const reserves = [];
    for (const id of list) {
      const res = (await c.view(pool, 'get_reserve', addr(id))) as { config: Record<string, bigint | number | boolean> };
      const label = id === s.usdc ? 'USDC' : id === s.rwa.sac ? s.rwa.code : id;
      const want = id === s.usdc ? plan?.usdcReserve : id === s.rwa.sac ? plan?.rwaReserve : undefined;
      const fields = ['decimals', 'c_factor', 'l_factor', 'util', 'max_util', 'r_base', 'r_one', 'r_two', 'r_three', 'reactivity', 'supply_cap', 'enabled'] as const;
      reserves.push({
        asset: id,
        label,
        c_factor: Number(res.config['c_factor']),
        l_factor: Number(res.config['l_factor']),
        util: Number(res.config['util']),
        max_util: Number(res.config['max_util']),
        supply_cap: String(res.config['supply_cap']),
        matchesPlan: want ? fields.every((f) => String(res.config[f]) === String(want[f])) : false,
      });
    }
    const data = (await c.view(s.backstop, 'pool_data', addr(pool))) as { blnd: bigint; usdc: bigint; tokens: bigint };
    out.pool = {
      id: pool,
      status: Number(config.status),
      oracleIsAdapter: config.oracle === s.adapter,
      minCollateral: String(config.min_collateral),
      reserves,
      backstop: { lp: String(data.tokens), blnd: String(data.blnd), usdc: String(data.usdc), thresholdMet: backstopThresholdMet(BigInt(data.blnd), BigInt(data.usdc)) },
      rwaAuthorized: (await c.view(s.rwa.sac, 'authorized', addr(pool))) === true,
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Recovery: a deploy that went through but whose answer the browser lost
// ---------------------------------------------------------------------------

interface HorizonOp {
  type: string;
  transaction_hash: string;
  transaction_successful?: boolean;
  parameters?: { value: string; type: string }[];
}

/**
 * Find the pool this wallet deployed for this plan: the wallet's recent
 * operations on Horizon (successful only), the factory `deploy` call with this
 * plan's salt, and its return value from Soroban RPC (kept for the RPC's
 * history window, 7 days by default). Checked with the factory's `is_pool`.
 */
export async function recover(raw: unknown): Promise<{ pool: string | null; hash: string | null; detail: string }> {
  const r = (raw ?? {}) as Record<string, unknown>;
  const address = account(r['address']);
  const plan = parsePlan(r['plan']);
  const s = stack();
  const c = chain();
  const salt = deploySalt(address, plan).toString('base64');
  const horizon = (env()['HORIZON_URL'] ?? 'https://horizon-testnet.stellar.org').replace(/\/+$/, '');
  let url: string | null = `${horizon}/accounts/${address}/operations?order=desc&limit=200`;
  for (let page = 0; page < 5 && url; page++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (res.status === 404) return { pool: null, hash: null, detail: 'the wallet has no history on testnet' };
    if (!res.ok) throw new BadRequest(`Horizon returned HTTP ${res.status}`);
    const body = (await res.json()) as { _embedded?: { records?: HorizonOp[] }; _links?: { next?: { href?: string } } };
    const records = body._embedded?.records ?? [];
    for (const op of records) {
      if (op.type !== 'invoke_host_function' || op.transaction_successful === false) continue;
      const p = op.parameters ?? [];
      if (p.length < 5) continue;
      const contractId = scValToNative(xdr.ScVal.fromXDR(p[0]!.value, 'base64'));
      const fn = scValToNative(xdr.ScVal.fromXDR(p[1]!.value, 'base64'));
      if (contractId !== s.poolFactory || fn !== 'deploy') continue;
      const saltArg = scValToNative(xdr.ScVal.fromXDR(p[4]!.value, 'base64')) as unknown;
      if (!(saltArg instanceof Uint8Array) || Buffer.from(saltArg).toString('base64') !== salt) continue;
      const tx = await c.server.getTransaction(op.transaction_hash);
      if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS || !tx.returnValue) {
        return { pool: null, hash: op.transaction_hash, detail: `the deploy is tx ${op.transaction_hash}, but the RPC no longer has its result: open it in the explorer` };
      }
      const pool = scValToNative(tx.returnValue);
      if (typeof pool !== 'string' || !StrKey.isValidContract(pool) || (await c.view(s.poolFactory, 'is_pool', addr(pool))) !== true) {
        throw new BadRequest(`tx ${op.transaction_hash} did not return a factory pool`);
      }
      return { pool, hash: op.transaction_hash, detail: 'found the deploy of this plan' };
    }
    url = records.length === 200 ? (body._links?.next?.href ?? null) : null;
  }
  return { pool: null, hash: null, detail: 'no deploy of this plan from this wallet in its recent history' };
}
