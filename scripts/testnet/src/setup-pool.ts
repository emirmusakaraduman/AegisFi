#!/usr/bin/env node
/**
 * Phase 4: an AegisFi-guarded Blend v2 pool on TESTNET, end to end.
 *
 *   stellar contract build && node scripts/testnet/src/deploy-oracles.ts && node scripts/testnet/src/multisig-admin.ts
 *   node --conditions=aegisfi-source scripts/testnet/src/setup-pool.ts   # or: pnpm setup:pool (root)
 *
 * Steps (each logged; a failing step stops the run with its reason):
 *   1. Mock RWA: classic asset with AUTH_REQUIRED + AUTH_REVOCABLE + AUTH_CLAWBACK_ENABLED, and its SAC.
 *   2. Mock oracle: write the RWA price (the risk engine's ref price).
 *   3. Adapter: RWA `Guarded` and USDC `Fixed` configs from the risk engine, signed by the multisig admin.
 *   4. Blend v2 stack from blend-utils' wasm (D9: our own BLND/USDC, comet LP,
 *      emitter, backstop, pool factory), then the pool with `oracle = adapter`.
 *   5. Reserves from the risk engine's recommendation, set while the pool is in status 6.
 *   6. Backstop: mint BLND:USDC LP and deposit it until the threshold is met.
 *   7. Activate the pool (`set_status(0)`).
 *   8. Authorize the pool contract and a demo liquidator on the RWA SAC.
 *   9. Demo: a lender supplies USDC; a borrower supplies RWA collateral and borrows USDC.
 *  10. Hand the pool admin to the adapter's multisig (propose_admin + accept_admin):
 *      after the 7-day timelock the pool admin could raise the RWA reserve's
 *      c_factor or supply_cap, so the B_max bound rests on it too.
 *  11. Pool guard (D15): deploy `contracts/pool-guard` (admin = the multisig,
 *      guardian = the adapter's), hand it the pool admin, then exercise it:
 *      the guardian puts the pool on ice (status 2), a borrow fails while a
 *      liquidation would not (Blend's status rules), and the multisig sets the
 *      pool active again through `admin_call`. D18: the guard is built with
 *      a reserve limit per reserve equal to its current config, and a
 *      `queue_set_reserve` that raises the RWA c_factor is shown to fail
 *      (`ReserveOverLimit`, #9).
 *
 * Testnet only. Secrets live only in `.env` and are never printed. State
 * (addresses, done steps) goes to `scripts/testnet/deployments/testnet.local.json`
 * so a re-run continues where a failed run stopped; `--fresh` starts over.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Asset, AuthClawbackEnabledFlag, AuthRequiredFlag, AuthRevocableFlag, Keypair, Operation, StrKey, scValToNative, xdr } from '@stellar/stellar-sdk';
import { loadRiskConfig, parseRiskCard, recommend, type RiskReport } from '@aegisfi/risk-engine';
import {
  BLEND_WASM,
  PoolStatus,
  RequestType,
  SCALAR_7,
  addr,
  adapterConfigScVal,
  backstopThresholdMet,
  bytes32,
  contractIdFor,
  fmt7,
  capPriceOf,
  healthFactor,
  maxBorrow,
  i128,
  limitOf,
  poolInitMetaScVal,
  requestsScVal,
  reserveConfigErrors,
  reserveConfigScVal,
  reserveLimitsScVal,
  u32,
  u64,
  units7,
  type AdapterConfigInput,
  type BlendWasm,
  type ReserveConfigInput,
} from './blend.ts';
import { EnvFile } from './env-file.ts';
import { BACKSTOP_LP, BACKSTOP_TAKE_RATE, MAX_POSITIONS, POOL_NAME, USDC_RESERVE_BASE } from './pool-params.ts';
import { parseSignerSecrets } from './multisig.ts';
import { bindState, readState, writeState, type State } from './setup-state.ts';
import { fundWithFriendbot } from './retry.ts';
import { Soroban, sep40AssetScVal, testnetSettings, wasmHash } from './soroban.ts';

const bigintJson = (_k: string, v: unknown): unknown => (typeof v === 'bigint' ? v.toString() : v);

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const WASM_DIR = fileURLToPath(new URL('../wasm/blend/', import.meta.url));
const STATE_PATH = fileURLToPath(new URL('../deployments/testnet.local.json', import.meta.url));
const CARD_PATH = join(ROOT, 'packages', 'analyzer', 'examples', 'ustry-mainnet.json');
const POOL_GUARD_WASM = join(ROOT, 'target', 'wasm32v1-none', 'release', 'pool_guard.wasm');

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/**
 * The mock RWA stands in for USTRY: the risk engine runs on the real USTRY
 * card (mainnet snapshot) with the setup this script builds.
 */
/**
 * The risk engine's inputs. USTRY (the card) needs the issuer's NAV, and its
 * issuer can freeze, so the engine also needs the backstop: BACKSTOP_LP is
 * ≈ 500,010 BLND + 12,500 USDC, ≈ $62,500 at the simulator's BLND price of
 * $0.10 (testnet BLND has no market). Without them it answers NEEDS_INPUT.
 */
const RISK_ASSUMPTIONS = {
  liquidationDays: 1,
  targetPoolSizeUsd: 1_000_000,
  plannedSetup: { usesAegisAdapter: true, liquidatorAuthorizationPlanned: true, referenceNavUsd: 1.08 },
  backstopUsd: 62_500,
};

/** blend-utils mock-example: comet BLND:USDC 80/20, seeded with 1,000 BLND + 25 USDC, 0.3% fee. */
const COMET = { weights: [8_000_000n, 2_000_000n], seed: [units7(1_000), units7(25)], swapFee: 30_000n };
/** blend-utils' controller burn address for the comet. */
const NULL_CONTROLLER = 'GCVJMEUXNIN7BYI4ERWW66ZJNTXRU2AWM65ZDYOODH5ZEZUM7UZXDEAD';

const DEMO = {
  lenderUsdc: units7(100_000),
  borrowerRwa: units7(10_000),
  borrowUsdc: units7(5_000),
};

// ---------------------------------------------------------------------------
// Logging, state, keys
// ---------------------------------------------------------------------------

const t0 = Date.now();
function log(msg = ''): void {
  process.stdout.write(`${msg}\n`);
}
function detail(msg: string): void {
  log(`        ${msg}`);
}
function txLink(hash: string): string {
  return `tx ${hash.slice(0, 12)}…`;
}

function saveState(state: State): void {
  writeState(STATE_PATH, state);
}

/** D17 starting values (docs/decisions/D17.md): reset from `pnpm nav-watch` data before use beyond testnet. */
const NAV_DISAGREE_BPS = 300;
const NAV_CONFIRM_SECS = 3_300;
const NAV_MAX_AGE_SECS = 46_800;
/** D19 standby: an outage is bridged from the stored price and the NAV for at most 6 h (docs/decisions/D19.md). */
const NAV_FALLBACK_SECS = 21_600;

const STEPS = 11;
async function step(state: State, n: number, title: string, run: () => Promise<void>): Promise<void> {
  const key = `step${n}`;
  log(`\n[${n}/${STEPS}] ${title}`);
  if (state[key] === true) {
    detail('done in an earlier run (state file); skipped as already complete');
    return;
  }
  const started = Date.now();
  try {
    await run();
  } catch (e) {
    log(`        FAILED after ${((Date.now() - started) / 1000).toFixed(1)} s`);
    throw new Error(`Step ${n} (${title}) failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
  state[key] = true;
  saveState(state);
  detail(`ok (${((Date.now() - started) / 1000).toFixed(1)} s)`);
}

async function friendbot(url: string, account: string, soroban: Soroban): Promise<boolean> {
  try {
    await soroban.server.getAccount(account);
    return false;
  } catch {
    await fundWithFriendbot(url, account);
    return true;
  }
}

/** A key from `.env`, generated (and saved, never printed) if empty. */
function keyFromEnv(env: EnvFile, name: string): Keypair {
  const secret = env.read()[name] ?? '';
  if (StrKey.isValidEd25519SecretSeed(secret)) return Keypair.fromSecret(secret);
  if (secret !== '') throw new Error(`${name} in .env is not a valid S... secret key`);
  const k = Keypair.random();
  env.set({ [name]: k.secret() });
  return k;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { fresh: { type: 'boolean', default: false }, 'dry-run': { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h', default: false } },
    strict: true,
  });
  if (values.help) {
    log('Usage: node --conditions=aegisfi-source scripts/testnet/src/setup-pool.ts [--fresh] [--dry-run]');
    log('--dry-run checks the prerequisites and prints the saved progress; no key is created, nothing is sent.');
    log('Builds an AegisFi-guarded Blend v2 pool on testnet end to end. --fresh ignores the saved state.');
    return;
  }

  const env = new EnvFile(join(ROOT, '.env'));
  const vars = env.read();
  const settings = testnetSettings(vars);
  const horizonUrl = (vars['HORIZON_URL'] ?? '').replace(/\/+$/, '');
  if (!/^https:\/\/horizon-testnet\.stellar\.org$/.test(horizonUrl)) throw new Error('HORIZON_URL must be https://horizon-testnet.stellar.org');
  const soroban = new Soroban(settings);
  const network = await soroban.server.getNetwork();
  if (network.passphrase !== settings.passphrase) throw new Error(`RPC serves "${network.passphrase}", not testnet`);
  const state = readState(STATE_PATH, values.fresh);

  log(`AegisFi Phase 4 setup: testnet (protocol ${network.protocolVersion}) via ${settings.rpcUrl}`);
  log(`State      ${STATE_PATH}${values.fresh ? ' (fresh)' : ''}`);

  // --- Prerequisites: Phase 2 contracts, multisig, keys ----------------------------
  const mockId = vars['MOCK_ORACLE_ID'] ?? '';
  const adapterId = vars['AEGIS_ADAPTER_ID'] ?? '';
  for (const [name, id] of [['MOCK_ORACLE_ID', mockId], ['AEGIS_ADAPTER_ID', adapterId]] as const) {
    if (!(await soroban.contractExists(id))) throw new Error(`${name} (${id || 'empty'}) is not on testnet: run deploy-oracles.ts first`);
  }
  const multisig = vars['MULTISIG_ADMIN_ACCOUNT'] ?? '';
  const threshold = Number(vars['MULTISIG_THRESHOLD']);
  const multisigKeys = parseSignerSecrets(vars['MULTISIG_SIGNER_SECRETS']).map((s) => Keypair.fromSecret(s));
  if ((await soroban.view(adapterId, 'admin')) !== multisig || multisigKeys.length < threshold) {
    throw new Error('The adapter admin is not the multisig in .env: run multisig-admin.ts first');
  }
  const oracleDecimals = Number(await soroban.view(adapterId, 'decimals'));
  // Saved progress is only valid for the same Phase 2 contracts and admin.
  bindState(state, { mockOracle: mockId, adapter: adapterId, adapterAdmin: multisig });
  if (values['dry-run']) {
    log('\nDry run: prerequisites are in place (Phase 2 contracts, multisig admin). Nothing is created or sent.');
    for (let n = 1; n <= STEPS; n++) log(`  step ${String(n).padStart(2)}  ${state[`step${n}`] === true ? 'done' : 'pending'}`);
    log(`  ${Object.keys(state).filter((k) => k.startsWith('step') && state[k] === true).length}/${STEPS} steps done`);
    return;
  }
  saveState(state);

  const admin = keyFromEnv(env, 'ADMIN_SECRET');
  /** A fixed 32-byte salt per deployment of this admin and adapter (resume-safe, no duplicates). */
  const saltFor = (label: string): Buffer => createHash('sha256').update(`aegisfi-setup|${admin.publicKey()}|${adapterId}|${label}`).digest();
  const issuer = keyFromEnv(env, 'RWA_ISSUER_SECRET');
  const whale = keyFromEnv(env, 'WHALE_SECRET');
  const borrower = keyFromEnv(env, 'BORROWER_SECRET');
  const liquidator = keyFromEnv(env, 'LIQUIDATOR_SECRET');
  if ((await soroban.view(mockId, 'admin')) !== admin.publicKey()) throw new Error('ADMIN_SECRET is not the mock oracle admin');
  log('\nAccounts');
  for (const [name, k] of [['admin', admin], ['rwa issuer', issuer], ['whale/lender', whale], ['borrower', borrower], ['liquidator', liquidator]] as const) {
    const funded = await friendbot(settings.friendbotUrl, k.publicKey(), soroban);
    detail(`${name.padEnd(13)} ${k.publicKey()}${funded ? ' (funded by friendbot)' : ''}`);
  }
  detail(`${'adapter admin'.padEnd(13)} ${multisig} (${threshold}-of-${multisigKeys.length} multisig)`);
  const multisigSigners = multisigKeys.slice(0, threshold);

  // --- Risk engine: the parameters every later step uses ---------------------------------
  log('\nRisk engine');
  const card = parseRiskCard(JSON.parse(readFileSync(CARD_PATH, 'utf8')));
  const report: RiskReport = recommend(card, RISK_ASSUMPTIONS, { config: loadRiskConfig(), configSource: 'packages/risk-engine/config/risk-config.json' });
  detail(`card       ${card.token.code ?? card.token.symbol} (${card.network}, ${card.generatedAt}) as the mock RWA's stand-in`);
  detail(`verdict    ${report.verdict.status}: ${report.verdict.summary}`);
  const rec = report.recommendations;
  if (report.verdict.status !== 'RECOMMENDED' || !rec) {
    throw new Error(`The risk engine does not recommend this collateral: ${report.verdict.reasons.join('; ')}`);
  }
  if (report.analysis?.prices.oracleDecimals !== oracleDecimals) {
    throw new Error(`Risk engine priced in ${report.analysis?.prices.oracleDecimals} decimals, the adapter uses ${oracleDecimals}`);
  }
  const rwaReserve: ReserveConfigInput = { ...(rec.rwaReserve.config as unknown as ReserveConfigInput) };
  // The supply cap is in the card token's decimals; classic assets (the mock RWA) have 7.
  if (rwaReserve.decimals !== 7) throw new Error(`card token has ${rwaReserve.decimals} decimals, the mock RWA has 7: supply_cap would be off`);
  const usdcReserve: ReserveConfigInput = {
    ...USDC_RESERVE_BASE,
    index: 0,
    util: rec.debtReserve.util.onChain as number,
    max_util: rec.debtReserve.max_util.onChain as number,
  };
  const rwaAdapter: AdapterConfigInput = { ...(rec.adapter.rwa.config as unknown as AdapterConfigInput) };
  const usdcAdapter = rec.adapter.debt.config as unknown as AdapterConfigInput;
  const minCollateral = BigInt(rec.pool.min_collateral.onChain as string);
  for (const [name, c] of [['RWA', rwaReserve], ['USDC', usdcReserve]] as const) {
    const errors = reserveConfigErrors(c);
    if (errors.length > 0) throw new Error(`${name} reserve config fails Blend's validation: ${errors.join(', ')}`);
  }
  // l_factor cannot be lowered to 0 later (docs/INTERFACES.md): the RWA must start unborrowable.
  if (rwaReserve.l_factor !== 0) throw new Error(`the RWA reserve must have l_factor 0, the recommendation gives ${rwaReserve.l_factor}`);
  detail(`RWA        c_factor ${rwaReserve.c_factor / 1e7}, l_factor ${rwaReserve.l_factor}, supply_cap ${fmt7(BigInt(rwaReserve.supply_cap))}`);
  detail(`USDC       util ${usdcReserve.util / 1e7}, max_util ${usdcReserve.max_util / 1e7} (other fields: USDC_RESERVE_BASE)`);
  detail(
    `adapter    RWA ref ${rwaAdapter.ref_price} cap ${rwaAdapter.cap_bps} bps band ${rwaAdapter.hard_band_bps} bps low band ${rwaAdapter.low_band_bps ?? 0} bps window ${rwaAdapter.window_secs ?? 0} s max age ${rwaAdapter.max_age_secs} s ref step ${rwaAdapter.max_ref_step_bps ?? 0} bps; USDC fixed ${usdcAdapter.ref_price}`,
  );
  detail(`pool       min_collateral ${minCollateral} (${rec.pool.min_collateral.value} USD)`);
  writeFileSync(join(dirname(STATE_PATH), 'risk-report.local.json'), `${JSON.stringify(report, null, 2)}\n`);

  // --- Assets (needed by several steps) ------------------------------------------------
  const rwaCode = vars['RWA_ASSET_CODE'] || 'AEGRWA';
  const RWA = new Asset(rwaCode, issuer.publicKey());
  const BLND = new Asset('BLND', admin.publicKey());
  const USDC = new Asset('USDC', admin.publicKey());
  const sac = (a: Asset) => a.contractId(settings.passphrase);
  const rwaId = sac(RWA);
  const blndId = sac(BLND);
  const usdcId = sac(USDC);

  // D17: with a NAV oracle on the adapter (deploy-oracles.ts: the NAV mock), the
  // RWA gets the NAV check. Starting values of docs/decisions/D17.md; confirm_secs
  // is limited to what the adapter reads (11 source resolutions).
  const navOracle = (await soroban.view(adapterId, 'nav_oracle').catch(() => null)) as string | null;
  const navMockId = vars['MOCK_NAV_ORACLE_ID'] ?? '';
  if (navOracle) {
    const resolution = Number(await soroban.view(mockId, 'resolution'));
    rwaAdapter.nav = { asset: { kind: 'stellar', address: rwaId }, disagree_bps: NAV_DISAGREE_BPS, confirm_secs: Math.min(NAV_CONFIRM_SECS, 11 * resolution), nav_max_age_secs: NAV_MAX_AGE_SECS, fallback_secs: NAV_FALLBACK_SECS };
    detail(`adapter    RWA NAV check (D17): NAV oracle ${navOracle}, disagree ${NAV_DISAGREE_BPS} bps, confirm ${rwaAdapter.nav.confirm_secs} s, NAV max age ${NAV_MAX_AGE_SECS} s`);
  }

  const changeTrust = async (who: Keypair, assets: Asset[], label: string) => {
    const missing: Asset[] = [];
    for (const a of assets) {
      try {
        await soroban.server.getTrustline(who.publicKey(), a);
      } catch {
        missing.push(a);
      }
    }
    if (missing.length === 0) return;
    const { hash } = await soroban.submitClassic(who.publicKey(), [who], missing.map((asset) => Operation.changeTrust({ asset })), label);
    detail(`trustlines ${missing.map((a) => a.code).join(', ')} for ${label.split(' ')[0]} (${txLink(hash)})`);
  };
  const sacMint = async (asset: Asset, assetAdmin: Keypair, to: string, amount: bigint) => {
    const { hash } = await soroban.invoke(assetAdmin, sac(asset), 'mint', [addr(to), i128(amount)], `mint ${asset.code}`);
    detail(`minted ${fmt7(amount)} ${asset.code} to ${to.slice(0, 8)}… (${txLink(hash)})`);
  };

  // --- 1. Mock RWA ---------------------------------------------------------------------
  await step(state, 1, `Mock RWA token ${rwaCode} (AUTH_REQUIRED + AUTH_REVOCABLE + AUTH_CLAWBACK_ENABLED) and its SAC`, async () => {
    const flags = AuthRequiredFlag | AuthRevocableFlag | AuthClawbackEnabledFlag;
    const issuerFlags = async (): Promise<Record<string, boolean>> => {
      const res = await fetch(`${horizonUrl}/accounts/${encodeURIComponent(issuer.publicKey())}`);
      if (!res.ok) throw new Error(`Horizon /accounts/${issuer.publicKey()}: HTTP ${res.status}`);
      return ((await res.json()) as { flags: Record<string, boolean> }).flags;
    };
    const wanted = (f: Record<string, boolean>) => f['auth_required'] === true && f['auth_revocable'] === true && f['auth_clawback_enabled'] === true;
    if (!wanted(await issuerFlags())) {
      const { hash } = await soroban.submitClassic(issuer.publicKey(), [issuer], [Operation.setOptions({ setFlags: flags as never })], 'issuer flags');
      detail(`issuer flags set (${txLink(hash)})`);
    }
    const f = await issuerFlags();
    detail(`Horizon flags: ${JSON.stringify(f)}`);
    if (!wanted(f)) throw new Error('issuer flags not set as expected');
    const id = await soroban.deploySac(issuer, RWA, rwaCode);
    if (id !== rwaId) throw new Error(`SAC ${id} != derived ${rwaId}`);
    detail(`SAC        ${rwaId}`);
    detail(`SAC admin  ${String(await soroban.view(rwaId, 'admin'))} (= issuer)`);
    state['rwaSac'] = rwaId;
  });

  // --- 2. Mock oracle price ----------------------------------------------------------------
  const ledgerTime = async (): Promise<number> => {
    const latest = await soroban.server.getLatestLedger();
    const page = await soroban.server.getLedgers({ startLedger: latest.sequence, pagination: { limit: 1 } });
    const t = Number(page.ledgers[0]?.ledgerCloseTime);
    // A guessed (local) time could lie ahead of the ledger: the adapter then returns None.
    if (!Number.isSafeInteger(t) || t <= 0) throw new Error(`RPC gave no close time for ledger ${latest.sequence}`);
    return t;
  };
  const writePrice = async (): Promise<void> => {
    const ts = await ledgerTime();
    const { hash } = await soroban.invoke(admin, mockId, 'set_price', [sep40AssetScVal({ kind: 'stellar', address: rwaId }), i128(rwaAdapter.ref_price), u64(ts)], 'mock set_price');
    detail(`mock.set_price(${rwaCode}, ${rwaAdapter.ref_price}, ${ts}) (${txLink(hash)})`);
    // USDC's market price: the adapter never reads it (Fixed, D2), the monitor's peg check does.
    const u = await soroban.invoke(admin, mockId, 'set_price', [sep40AssetScVal({ kind: 'stellar', address: usdcId }), i128(usdcAdapter.ref_price), u64(ts)], 'mock set_price USDC');
    detail(`mock.set_price(USDC, ${usdcAdapter.ref_price}, ${ts}) for the peg monitor (${txLink(u.hash)})`);
    // D17: the NAV feed stand-in at the reference, in its own decimals.
    if (navOracle && navOracle === navMockId) {
      const navDecimals = Number(await soroban.view(navMockId, 'decimals'));
      const navPrice = BigInt(rwaAdapter.ref_price) / 10n ** BigInt(oracleDecimals - navDecimals);
      const n = await soroban.invoke(admin, navMockId, 'set_price', [sep40AssetScVal({ kind: 'stellar', address: rwaId }), i128(navPrice), u64(ts)], 'NAV mock set_price');
      detail(`NAV mock.set_price(${rwaCode}, ${navPrice}, ${ts}) (${txLink(n.hash)})`);
    }
  };
  await step(state, 2, 'Write the RWA price to the mock oracle', async () => {
    await writePrice();
    const last = (await soroban.view(mockId, 'lastprice', sep40AssetScVal({ kind: 'stellar', address: rwaId }))) as { price: bigint; timestamp: bigint } | null;
    if (!last || last.price !== BigInt(rwaAdapter.ref_price)) throw new Error(`mock.lastprice returned ${JSON.stringify(last, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
    detail(`mock.lastprice = ${last.price} @ ${last.timestamp}`);
  });

  // --- 3. Adapter configs ------------------------------------------------------------------
  await step(state, 3, 'Configure the adapter (RWA Guarded, USDC Fixed), signed by the multisig', async () => {
    // A resumed run may come long after step 2: the check below reads a price
    // that must be fresh (max_age_secs), and the mock oracle has no feeder.
    await writePrice();
    for (const [label, id, cfg] of [[rwaCode, rwaId, rwaAdapter], ['USDC', usdcId, usdcAdapter]] as const) {
      // D10: only a new asset's first config applies at once; a configured one
      // changes only via queue_asset_config + a 7-day timelock.
      const existing = await soroban.view(adapterId, 'asset_config', sep40AssetScVal({ kind: 'stellar', address: id }));
      if (existing !== null) {
        const want = scValToNative(adapterConfigScVal(cfg));
        const same = JSON.stringify(existing, bigintJson) === JSON.stringify(want, bigintJson);
        if (!same) {
          throw new Error(
            `${label} is already configured on the adapter with a different config; it can only change through queue_asset_config (7-day timelock, D10). Deploy a fresh adapter (deploy-oracles.ts --force) or queue the change.`,
          );
        }
        detail(`${label} already configured with this config: kept`);
        continue;
      }
      const op = Operation.invokeContractFunction({
        contract: adapterId,
        function: 'set_asset_config',
        args: [sep40AssetScVal({ kind: 'stellar', address: id }), adapterConfigScVal(cfg)],
      });
      const { hash } = await soroban.submitAs(multisig, multisigSigners, op, `set_asset_config ${label}`);
      detail(`set_asset_config(${label} ${id.slice(0, 8)}…, ${cfg.mode}) by ${threshold}-of-${multisigKeys.length} (${txLink(hash)})`);
    }
    const assets = (await soroban.view(adapterId, 'assets')) as string[][];
    detail(`adapter.assets() = ${JSON.stringify(assets)}`);
    const rwaPrice = (await soroban.view(adapterId, 'lastprice', sep40AssetScVal({ kind: 'stellar', address: rwaId }))) as { price: bigint } | null;
    const usdcPrice = (await soroban.view(adapterId, 'lastprice', sep40AssetScVal({ kind: 'stellar', address: usdcId }))) as { price: bigint } | null;
    detail(`adapter.lastprice(${rwaCode}) = ${rwaPrice?.price ?? 'None'}, lastprice(USDC) = ${usdcPrice?.price ?? 'None'}`);
    if (rwaPrice?.price !== BigInt(rwaAdapter.ref_price) || usdcPrice?.price !== BigInt(usdcAdapter.ref_price)) {
      throw new Error('adapter does not return the configured prices');
    }
  });

  // --- 4. Blend v2 stack and pool --------------------------------------------------------------
  await step(state, 4, 'Blend v2 (own stack from blend-utils wasm, D9) and the pool with oracle = adapter', async () => {
    // Tokens: our own BLND and USDC, issued by the admin key (blend-utils mock-example).
    for (const [a, label] of [[BLND, 'BLND'], [USDC, 'USDC']] as const) {
      await soroban.deploySac(admin, a, label);
      detail(`${label.padEnd(10)} SAC ${sac(a)} (issuer = admin)`);
    }
    state['blnd'] = blndId;
    state['usdc'] = usdcId;

    // Wasm: verify the vendored files, upload if missing (they are on testnet already).
    const hashes = {} as Record<BlendWasm, string>;
    for (const name of Object.keys(BLEND_WASM) as BlendWasm[]) {
      const wasm = readFileSync(join(WASM_DIR, `${name}.wasm`));
      const h = wasmHash(wasm);
      if (h !== BLEND_WASM[name]) throw new Error(`${name}.wasm hash ${h} != expected ${BLEND_WASM[name]}`);
      const up = await soroban.uploadWasm(admin, wasm, name);
      hashes[name] = up.hash;
      detail(`wasm ${name.padEnd(13)} ${h.slice(0, 16)}… ${up.uploaded ? 'uploaded' : 'already on testnet'}`);
    }

    // Comet BLND:USDC 80/20 via our own comet factory.
    if (!state['comet']) {
      const { id: factory, existed } = await soroban.deployOnce(admin, hashes.comet_factory, [], 'comet factory', saltFor('comet-factory'));
      if (!existed) await soroban.invoke(admin, factory, 'init', [bytes32(Buffer.from(hashes.comet, 'hex'))], 'comet factory init');
      detail(`comet factory ${factory}`);
      const { value } = await soroban.invoke(
        admin,
        factory,
        'new_c_pool',
        [
          bytes32(saltFor('comet')),
          addr(admin.publicKey()),
          xdr.ScVal.scvVec([addr(blndId), addr(usdcId)]),
          xdr.ScVal.scvVec(COMET.weights.map(i128)),
          xdr.ScVal.scvVec(COMET.seed.map(i128)),
          i128(COMET.swapFee),
        ],
        'new_c_pool',
      );
      const comet = String(value);
      // init / new_c_pool are separate transactions from the deploy: check nobody else got there first.
      if ((await soroban.view(factory, 'is_c_pool', addr(comet))) !== true) throw new Error(`${comet} is not a pool of our comet factory`);
      const tokens = (await soroban.view(comet, 'get_tokens')) as string[];
      if (JSON.stringify(tokens) !== JSON.stringify([blndId, usdcId])) throw new Error(`comet tokens ${JSON.stringify(tokens)}`);
      await soroban.invoke(admin, comet, 'set_controller', [addr(NULL_CONTROLLER)], 'comet set_controller');
      if ((await soroban.view(comet, 'get_controller')) !== NULL_CONTROLLER) throw new Error('comet controller not burned');
      state['cometFactory'] = factory;
      state['comet'] = comet;
      saveState(state);
    }
    const comet = state['comet'] as string;
    detail(`comet LP   ${comet} (BLND:USDC 80/20, seeded ${fmt7(COMET.seed[0]!)} BLND + ${fmt7(COMET.seed[1]!)} USDC, controller burned)`);

    // Emitter, pool factory and backstop. The backstop's address is derived first (blend-utils deployBlend).
    if (!state['backstop']) {
      // Fixed salts: a resumed run finds what an interrupted one deployed instead of deploying twice.
      const backstopSalt = saltFor('backstop');
      const backstop = contractIdFor(admin.publicKey(), backstopSalt, settings.passphrase);
      const { id: emitter } = await soroban.deployOnce(admin, hashes.emitter, [], 'emitter', saltFor('emitter'));
      // initialize is a separate transaction: it fails if someone initialized first; check the result too.
      const initialized = await soroban.view(emitter, 'get_backstop').catch(() => null);
      if (initialized === null) await soroban.invoke(admin, emitter, 'initialize', [addr(blndId), addr(backstop), addr(comet)], 'emitter initialize');
      if ((await soroban.view(emitter, 'get_backstop')) !== backstop) throw new Error('emitter initialized with another backstop');
      detail(`emitter    ${emitter}`);
      const { id: factory } = await soroban.deployOnce(
        admin,
        hashes.pool_factory,
        [poolInitMetaScVal({ backstop, blndId, poolHashHex: hashes.pool })],
        'pool factory',
        saltFor('pool-factory'),
      );
      detail(`factory    ${factory}`);
      const { id: deployed } = await soroban.deployOnce(
        admin,
        hashes.backstop,
        [addr(comet), addr(emitter), addr(blndId), addr(usdcId), addr(factory), xdr.ScVal.scvVec([])],
        'backstop',
        backstopSalt,
      );
      if (deployed !== backstop) throw new Error(`backstop deployed at ${deployed}, derived ${backstop}`);
      Object.assign(state, { emitter, poolFactory: factory, backstop });
      saveState(state);
    }
    detail(`backstop   ${state['backstop']} (token = comet LP)`);

    // The pool.
    if (!state['pool']) {
      const { value, hash } = await soroban.invoke(
        admin,
        state['poolFactory'] as string,
        'deploy',
        [
          addr(admin.publicKey()),
          xdr.ScVal.scvString(POOL_NAME),
          bytes32(saltFor('pool')),
          addr(adapterId),
          u32(BACKSTOP_TAKE_RATE),
          u32(MAX_POSITIONS),
          i128(minCollateral),
        ],
        'pool factory deploy',
      );
      state['pool'] = String(value);
      saveState(state);
      detail(`pool       ${state['pool']} "${POOL_NAME}" (${txLink(hash)})`);
    }
    const config = (await soroban.view(state['pool'] as string, 'get_config')) as { oracle: string; status: number; min_collateral: bigint; bstop_rate: number; max_positions: number };
    detail(`get_config oracle ${config.oracle}, status ${config.status}, min_collateral ${config.min_collateral}, bstop_rate ${config.bstop_rate}, max_positions ${config.max_positions}`);
    if (config.oracle !== adapterId) throw new Error('pool oracle is not the adapter');
    if (config.status !== PoolStatus.Setup) throw new Error(`new pool status ${config.status}, expected 6`);
  });
  const pool = state['pool'] as string;

  // --- 5. Reserves ----------------------------------------------------------------------------------
  await step(state, 5, 'Reserves from the risk engine (queue_set_reserve + set_reserve in status 6, no timelock)', async () => {
    // D3: the adapter must price every reserve before the pool uses it.
    for (const [label, id] of [[rwaCode, rwaId], ['USDC', usdcId]] as const) {
      if (!(await soroban.view(adapterId, 'asset_config', sep40AssetScVal({ kind: 'stellar', address: id })))) {
        throw new Error(`adapter has no config for ${label}`);
      }
    }
    const list = (await soroban.view(pool, 'get_reserve_list')) as string[];
    for (const [label, id, cfg] of [['USDC', usdcId, usdcReserve], [rwaCode, rwaId, rwaReserve]] as const) {
      if (list.includes(id)) {
        detail(`${label} reserve already set`);
        continue;
      }
      const q = await soroban.invoke(admin, pool, 'queue_set_reserve', [addr(id), reserveConfigScVal(cfg)], `queue_set_reserve ${label}`);
      const s = await soroban.invoke(admin, pool, 'set_reserve', [addr(id)], `set_reserve ${label}`);
      detail(`${label.padEnd(6)} queued (${txLink(q.hash)}), set at index ${String(s.value)} (${txLink(s.hash)})`);
    }
    for (const [label, id, cfg] of [['USDC', usdcId, usdcReserve], [rwaCode, rwaId, rwaReserve]] as const) {
      const r = (await soroban.view(pool, 'get_reserve', addr(id))) as { config: Record<string, bigint | number | boolean> };
      const mismatches = (Object.keys(cfg) as (keyof ReserveConfigInput)[])
        .filter((k) => k !== 'index')
        .filter((k) => String(r.config[k]) !== String(cfg[k]));
      detail(`${label.padEnd(6)} on chain: c_factor ${r.config['c_factor']}, l_factor ${r.config['l_factor']}, util ${r.config['util']}, max_util ${r.config['max_util']}, supply_cap ${r.config['supply_cap']}, index ${r.config['index']}`);
      if (mismatches.length > 0) throw new Error(`${label} reserve differs on chain in ${mismatches.join(', ')}`);
    }
  });

  // --- 6. Backstop ------------------------------------------------------------------------------------
  await step(state, 6, 'Backstop: mint BLND:USDC LP and deposit it up to the threshold', async () => {
    const comet = state['comet'] as string;
    const backstop = state['backstop'] as string;
    let data = (await soroban.view(backstop, 'pool_data', addr(pool))) as { blnd: bigint; usdc: bigint; tokens: bigint };
    if (!backstopThresholdMet(data.blnd, data.usdc)) {
      await changeTrust(whale, [BLND, USDC], 'whale BLND/USDC');
      const lpHeld = BigInt(String(await soroban.view(comet, 'balance', addr(whale.publicKey()))));
      if (lpHeld < BACKSTOP_LP.lp) {
        await sacMint(BLND, admin, whale.publicKey(), BACKSTOP_LP.maxIn[0]!);
        await sacMint(USDC, admin, whale.publicKey(), BACKSTOP_LP.maxIn[1]!);
        const j = await soroban.invoke(whale, comet, 'join_pool', [i128(BACKSTOP_LP.lp), xdr.ScVal.scvVec(BACKSTOP_LP.maxIn.map(i128)), addr(whale.publicKey())], 'comet join_pool');
        detail(`join_pool: whale minted ${fmt7(BACKSTOP_LP.lp)} LP (${txLink(j.hash)})`);
      }
      const d = await soroban.invoke(whale, backstop, 'deposit', [addr(whale.publicKey()), addr(pool), i128(BACKSTOP_LP.lp)], 'backstop deposit');
      detail(`backstop.deposit(whale, pool, ${fmt7(BACKSTOP_LP.lp)} LP) → ${fmt7(BigInt(String(d.value)))} shares (${txLink(d.hash)})`);
      data = (await soroban.view(backstop, 'pool_data', addr(pool))) as typeof data;
    }
    const b = data.blnd / SCALAR_7;
    const u = data.usdc / SCALAR_7;
    detail(`pool_data: ${fmt7(data.tokens)} LP = ${fmt7(data.blnd)} BLND + ${fmt7(data.usdc)} USDC`);
    detail(`threshold: ${b}^4 × ${u} = ${(b ** 4n * u).toString()} ${backstopThresholdMet(data.blnd, data.usdc) ? '>=' : '<'} 1e25`);
    if (!backstopThresholdMet(data.blnd, data.usdc)) throw new Error('backstop threshold not met');
  });

  // --- 7. Activate -------------------------------------------------------------------------------------
  await step(state, 7, 'Activate the pool (set_status(0), admin active)', async () => {
    const { hash } = await soroban.invoke(admin, pool, 'set_status', [u32(PoolStatus.AdminActive)], 'set_status');
    const config = (await soroban.view(pool, 'get_config')) as { status: number };
    detail(`set_status(0) (${txLink(hash)}); get_config().status = ${config.status}`);
    if (config.status !== PoolStatus.AdminActive) throw new Error(`status ${config.status}, expected 0`);
  });

  // --- 8. Authorizations -----------------------------------------------------------------------------
  await step(state, 8, `Authorize the pool contract and a demo liquidator on the ${rwaCode} SAC`, async () => {
    await changeTrust(liquidator, [RWA, USDC], `liquidator ${rwaCode}/USDC`);
    for (const [label, who] of [['pool', pool], ['liquidator', liquidator.publicKey()]] as const) {
      const before = Boolean(await soroban.view(rwaId, 'authorized', addr(who)));
      if (!before) {
        const { hash } = await soroban.invoke(issuer, rwaId, 'set_authorized', [addr(who), xdr.ScVal.scvBool(true)], `set_authorized ${label}`);
        detail(`set_authorized(${label} ${who.slice(0, 8)}…, true) by the SAC admin (${txLink(hash)})`);
      }
      const after = Boolean(await soroban.view(rwaId, 'authorized', addr(who)));
      detail(`authorized(${label}) = ${after}`);
      if (!after) throw new Error(`${label} is not authorized`);
    }
  });

  // --- 9. Demo borrow --------------------------------------------------------------------------------
  await step(state, 9, `Demo: lender supplies USDC; borrower supplies ${rwaCode} collateral and borrows USDC`, async () => {
    // Lender liquidity.
    const reserveUsdc = (await soroban.view(pool, 'get_reserve', addr(usdcId))) as { data: { b_supply: bigint } };
    if (reserveUsdc.data.b_supply === 0n) {
      await changeTrust(whale, [USDC], 'whale USDC');
      await sacMint(USDC, admin, whale.publicKey(), DEMO.lenderUsdc);
      const s = await soroban.invoke(whale, pool, 'submit', [addr(whale.publicKey()), addr(whale.publicKey()), addr(whale.publicKey()), requestsScVal([{ request_type: RequestType.Supply, address: usdcId, amount: DEMO.lenderUsdc }])], 'lender supply');
      detail(`lender supplied ${fmt7(DEMO.lenderUsdc)} USDC (${txLink(s.hash)})`);
    }

    // Borrower: trustlines, authorization, RWA.
    await changeTrust(borrower, [RWA, USDC], `borrower ${rwaCode}/USDC`);
    if (!(await soroban.view(rwaId, 'authorized', addr(borrower.publicKey())))) {
      const { hash } = await soroban.invoke(issuer, rwaId, 'set_authorized', [addr(borrower.publicKey()), xdr.ScVal.scvBool(true)], 'set_authorized borrower');
      detail(`set_authorized(borrower, true) (${txLink(hash)})`);
    }
    const rwaBal = BigInt(String(await soroban.view(rwaId, 'balance', addr(borrower.publicKey()))));
    const positions0 = (await soroban.view(pool, 'get_positions', addr(borrower.publicKey()))) as { collateral: Record<string, bigint>; liabilities: Record<string, bigint> };
    const hasCollateral = Object.keys(positions0.collateral).length > 0;
    if (!hasCollateral && rwaBal < DEMO.borrowerRwa) await sacMint(RWA, issuer, borrower.publicKey(), DEMO.borrowerRwa - rwaBal);

    // A fresh price (a real feed updates every resolution), then read it through the adapter.
    await writePrice();
    const price = (await soroban.view(adapterId, 'lastprice', sep40AssetScVal({ kind: 'stellar', address: rwaId }))) as { price: bigint; timestamp: bigint } | null;
    if (!price) throw new Error('adapter returns None for the RWA');
    detail(`adapter.lastprice(${rwaCode}) = ${price.price} @ ${price.timestamp}`);

    if (!hasCollateral) {
      const c = await soroban.invoke(borrower, pool, 'submit', [addr(borrower.publicKey()), addr(borrower.publicKey()), addr(borrower.publicKey()), requestsScVal([{ request_type: RequestType.SupplyCollateral, address: rwaId, amount: DEMO.borrowerRwa }])], 'supply collateral');
      detail(`borrower supplied ${fmt7(DEMO.borrowerRwa)} ${rwaCode} as collateral (${txLink(c.hash)})`);
    }
    if (Object.keys(positions0.liabilities).length === 0) {
      const before = BigInt(String(await soroban.view(usdcId, 'balance', addr(borrower.publicKey()))));
      const b = await soroban.invoke(borrower, pool, 'submit', [addr(borrower.publicKey()), addr(borrower.publicKey()), addr(borrower.publicKey()), requestsScVal([{ request_type: RequestType.Borrow, address: usdcId, amount: DEMO.borrowUsdc }])], 'borrow');
      const received = BigInt(String(await soroban.view(usdcId, 'balance', addr(borrower.publicKey())))) - before;
      detail(`borrower borrowed ${fmt7(DEMO.borrowUsdc)} USDC (${txLink(b.hash)}), wallet +${fmt7(received)} USDC`);
      if (received !== DEMO.borrowUsdc) throw new Error(`borrower received ${fmt7(received)} USDC, expected ${fmt7(DEMO.borrowUsdc)}`);
    }

    // Read back.
    const positions = (await soroban.view(pool, 'get_positions', addr(borrower.publicKey()))) as { collateral: Record<string, bigint>; liabilities: Record<string, bigint> };
    const usdcBal = BigInt(String(await soroban.view(usdcId, 'balance', addr(borrower.publicKey()))));
    const poolRwa = BigInt(String(await soroban.view(rwaId, 'balance', addr(pool))));
    detail(`positions  collateral ${JSON.stringify(positions.collateral, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}, liabilities ${JSON.stringify(positions.liabilities, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
    detail(`balances   borrower USDC ${fmt7(usdcBal)}, pool ${rwaCode} ${fmt7(poolRwa)}`);
    // The debt sits in this pool's USDC reserve (index from get_reserve), not just in the wallet.
    const usdcIndex = String(((await soroban.view(pool, 'get_reserve', addr(usdcId))) as { config: { index: number } }).config.index);
    const rwaIndex = String(((await soroban.view(pool, 'get_reserve', addr(rwaId))) as { config: { index: number } }).config.index);
    if (!(BigInt(positions.liabilities[usdcIndex] ?? 0n) > 0n)) throw new Error('no USDC liability in this pool');
    if (!(BigInt(positions.collateral[rwaIndex] ?? 0n) > 0n)) throw new Error(`no ${rwaCode} collateral in this pool`);
    const hf = healthFactor({
      collateralUnderlying: DEMO.borrowerRwa,
      collateralPrice: price.price,
      cFactor: rwaReserve.c_factor,
      liabilityUnderlying: DEMO.borrowUsdc,
      liabilityPrice: BigInt(usdcAdapter.ref_price),
      lFactor: usdcReserve.l_factor,
    });
    detail(`health factor = ${fmt7(hf)} (Blend requires ≥ 1.0000100 to borrow)`);
    const capPrice = capPriceOf(BigInt(rwaAdapter.ref_price), rwaAdapter.cap_bps);
    const bMax = maxBorrow({ supplyCap: BigInt(rwaReserve.supply_cap), capPrice, cFactor: rwaReserve.c_factor, debtPrice: BigInt(usdcAdapter.ref_price), debtLFactor: usdcReserve.l_factor });
    detail(`B_max = supply_cap ${fmt7(BigInt(rwaReserve.supply_cap))} × cap price ${capPrice} × c_factor ${rwaReserve.c_factor / 1e7} = ${fmt7(bMax)} USDC`);
  });

  // --- 10. Pool admin -> multisig ------------------------------------------------------------------
  await step(state, 10, 'Hand the pool admin to the multisig (propose_admin + accept_admin)', async () => {
    const current = await soroban.view(pool, 'get_admin');
    if (current !== multisig) {
      if (current !== admin.publicKey()) throw new Error(`pool admin is ${String(current)}, neither ADMIN_SECRET's key nor the multisig`);
      const p = await soroban.invoke(admin, pool, 'propose_admin', [addr(multisig)], 'pool propose_admin');
      detail(`propose_admin(multisig) by the deploy key (${txLink(p.hash)})`);
      const op = Operation.invokeContractFunction({ contract: pool, function: 'accept_admin', args: [] });
      const a = await soroban.submitAs(multisig, multisigSigners, op, 'pool accept_admin');
      detail(`accept_admin by ${threshold}-of-${multisigKeys.length} (${txLink(a.hash)})`);
    }
    const after = await soroban.view(pool, 'get_admin');
    detail(`pool.get_admin() = ${String(after)}`);
    if (after !== multisig) throw new Error('pool admin is not the multisig');
  });

  // --- 11. Pool guard (D15) ------------------------------------------------------------------------
  let guardId = typeof state['poolGuard'] === 'string' ? state['poolGuard'] : '';
  await step(state, 11, 'Pool guard (D15): guardian can stop new borrowing via the pool status, liquidations keep running', async () => {
    if (!existsSync(POOL_GUARD_WASM)) throw new Error(`${POOL_GUARD_WASM} missing: run \`stellar contract build\` first`);
    const guardian = keyFromEnv(env, 'GUARDIAN_SECRET');
    if ((await soroban.view(adapterId, 'guardian')) !== guardian.publicKey()) throw new Error('GUARDIAN_SECRET is not the adapter guardian');
    await friendbot(settings.friendbotUrl, guardian.publicKey(), soroban);
    if (!(await soroban.contractExists(guardId))) {
      const up = await soroban.uploadWasm(admin, readFileSync(POOL_GUARD_WASM), 'pool-guard');
      // D18: each reserve is limited to its current parameters; raising one needs the guard's 7-day queue.
      const limits = reserveLimitsScVal({ [rwaId]: limitOf(rwaReserve), [usdcId]: limitOf(usdcReserve) });
      guardId = await soroban.deploy(admin, up.hash, [addr(multisig), addr(pool), addr(adapterId), limits], 'pool-guard');
      state['poolGuard'] = guardId;
      saveState(state);
      detail(`pool-guard ${guardId} (wasm ${up.hash.slice(0, 16)}…${up.uploaded ? '' : ' already on testnet'})`);
    }
    if ((await soroban.view(guardId, 'guardian')) !== guardian.publicKey()) throw new Error('pool-guard does not read the adapter guardian');
    if ((await soroban.view(pool, 'get_admin')) !== guardId) {
      const op = Operation.invokeContractFunction({ contract: pool, function: 'propose_admin', args: [addr(guardId)] });
      const p = await soroban.submitAs(multisig, multisigSigners, op, 'pool propose_admin(guard)');
      detail(`propose_admin(pool-guard) by ${threshold}-of-${multisigKeys.length} (${txLink(p.hash)})`);
      const a = await soroban.invoke(admin, guardId, 'accept_pool_admin', [], 'guard accept_pool_admin');
      detail(`pool-guard.accept_pool_admin() (${txLink(a.hash)})`);
    }
    if ((await soroban.view(pool, 'get_admin')) !== guardId) throw new Error('pool admin is not the pool guard');
    detail(`pool.get_admin() = pool-guard; guard admin = multisig, guard.guardian() = adapter.guardian()`);
    // D18: a raise of the RWA c_factor above its limit is refused by the guard.
    const lim = (await soroban.view(guardId, 'reserve_limit', addr(rwaId))) as { max_c_factor: number; max_supply_cap: bigint } | null;
    if (lim === null) throw new Error('pool-guard has no reserve limit for the RWA');
    detail(`reserve limit ${rwaCode}: c_factor ≤ ${lim.max_c_factor / 1e7}, supply_cap ≤ ${fmt7(BigInt(lim.max_supply_cap))} (D18)`);
    const raise = { ...rwaReserve, c_factor: Math.min(lim.max_c_factor + 500_000, 10_000_000) };
    const over = await soroban
      .view(guardId, 'admin_call', xdr.ScVal.scvSymbol('queue_set_reserve'), xdr.ScVal.scvVec([addr(rwaId), reserveConfigScVal(raise)]))
      .then(
        () => null,
        (e: unknown) => (e instanceof Error ? e.message : String(e)),
      );
    if (over === null || !over.includes('#9')) throw new Error(`raising the RWA c_factor should fail with #9 (ReserveOverLimit), got: ${over ?? 'success'}`);
    detail(`queue_set_reserve(${rwaCode}, c_factor ${raise.c_factor / 1e7}) through the guard: simulation fails with Error(Contract, #9) ReserveOverLimit`);

    // Exercise: the guardian puts the pool on ice.
    const status = async () => ((await soroban.view(pool, 'get_config')) as { status: number }).status;
    const g = await soroban.invoke(guardian, guardId, 'pause_borrowing', [addr(guardian.publicKey())], 'guardian pause_borrowing');
    detail(`guardian pause_borrowing() (${txLink(g.hash)}): pool status ${await status()}`);
    if ((await status()) !== PoolStatus.AdminOnIce) throw new Error('pool not on ice after pause_borrowing');
    // A borrow now fails with InvalidPoolStatus (#1206) in simulation; the price is still served.
    await writePrice();
    const borrowSim = () =>
      soroban.view(pool, 'submit', addr(borrower.publicKey()), addr(borrower.publicKey()), addr(borrower.publicKey()), requestsScVal([{ request_type: RequestType.Borrow, address: usdcId, amount: units7(1) }]));
    const err = await borrowSim().then(
      () => null,
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    if (err === null || !err.includes('#1206')) throw new Error(`a borrow should fail with #1206 (InvalidPoolStatus) on ice, got: ${err ?? 'success'}`);
    detail('borrow while on ice: simulation fails with Error(Contract, #1206) InvalidPoolStatus');
    const price = await soroban.view(adapterId, 'lastprice', sep40AssetScVal({ kind: 'stellar', address: rwaId }));
    if (price === null) throw new Error('adapter returns None while the pool is on ice');
    detail(`adapter.lastprice(${rwaCode}) still answers: ${JSON.stringify(price, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))} (liquidations price normally)`);
    // The multisig lifts it through the guard.
    const lift = Operation.invokeContractFunction({ contract: guardId, function: 'admin_call', args: [xdr.ScVal.scvSymbol('set_status'), xdr.ScVal.scvVec([u32(0)])] });
    const l = await soroban.submitAs(multisig, multisigSigners, lift, 'guard admin_call set_status(0)');
    detail(`admin_call(set_status, [0]) by ${threshold}-of-${multisigKeys.length} (${txLink(l.hash)}): pool status ${await status()}`);
    if ((await status()) !== PoolStatus.AdminActive) throw new Error('pool not active again');
    await borrowSim();
    detail('borrow simulation succeeds again');
  });

  log(`\nDone in ${((Date.now() - t0) / 1000).toFixed(0)} s. Pool ${pool}`);
  log(`https://stellar.expert/explorer/testnet/contract/${pool}`);
  env.set({ RWA_SAC_ID: rwaId, AEGIS_POOL_ID: pool, AEGIS_POOL_GUARD_ID: guardId });
}

main().catch((e: unknown) => {
  process.stderr.write(`\n${e instanceof Error ? e.message : String(e)}\n`);
  if (e instanceof Error && e.cause instanceof Error && e.cause.stack) process.stderr.write(`${e.cause.stack}\n`);
  process.exitCode = 1;
});
