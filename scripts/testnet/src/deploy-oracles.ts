#!/usr/bin/env node
/**
 * Deploy `mock-oracle` and `aegis-adapter` to TESTNET and record their
 * addresses in the repo's `.env`.
 *
 *   stellar contract build                       # wasm into target/wasm32v1-none/release
 *   node scripts/testnet/src/deploy-oracles.ts   # or: pnpm --filter @aegisfi/testnet-scripts deploy:oracles
 *
 * - Testnet only: refuses any other network passphrase.
 * - `ADMIN_SECRET` / `GUARDIAN_SECRET` empty: generates a fresh testnet key,
 *   funds it with friendbot and writes it to `.env` (git-ignored). Secrets are
 *   never printed. The guardian (D10) is a separate single key: it can only
 *   put the pool on ice through the pool guard (D15) and cancel queued config
 *   or source changes, so it can act fast. It cannot replace itself.
 * - Re-running reuses contracts already in `.env` if their on-chain wasm equals
 *   the local build and their admin/source match; `--force` redeploys the adapter (a new
 *   pool must follow), `--force-mock` the mock oracle too.
 * - D17: a second `mock-oracle` stands in for the NAV feed (RedStone's
 *   SEP-40 feed on mainnet: 8 decimals, base Other(USD), 12 h resolution) and
 *   is the adapter's NAV oracle. `--force-nav` redeploys it (and the adapter).
 * - Assets are not configured here (Phase 4 does that per pool reserve).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { EnvFile } from './env-file.ts';
import { fundWithFriendbot } from './retry.ts';
import {
  Soroban,
  addressScVal,
  sep40AssetScVal,
  testnetSettings,
  u32ScVal,
  wasmHash,
  type Sep40Asset,
} from './soroban.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const WASM_DIR = join(ROOT, 'target', 'wasm32v1-none', 'release');

/**
 * Mock oracle settings: 14 decimals and 300 s like Reflector Pulse on mainnet
 * (docs/INTERFACES.md §14.2). The adapter takes its decimals from here (D5).
 */
const MOCK_BASE: Sep40Asset = { kind: 'other', symbol: 'USD' };
const MOCK_DECIMALS = 14;
const MOCK_RESOLUTION = 300;
/** The NAV feed stand-in (D17): RedStone's SEP-40 feed shape (docs/INTERFACES.md §27). */
const NAV_DECIMALS = 8;
const NAV_RESOLUTION = 43_200;

function log(msg: string): void {
  process.stdout.write(`${msg}\n`);
}

function readWasm(name: string): Uint8Array {
  const path = join(WASM_DIR, `${name}.wasm`);
  if (!existsSync(path)) throw new Error(`${path} not found: run \`stellar contract build\` first`);
  return readFileSync(path);
}

async function ensureKey(env: EnvFile, soroban: Soroban, friendbotUrl: string, name: 'ADMIN_SECRET' | 'GUARDIAN_SECRET', label: string): Promise<Keypair> {
  const secret = env.read()[name] ?? '';
  let key: Keypair;
  if (StrKey.isValidEd25519SecretSeed(secret)) {
    key = Keypair.fromSecret(secret);
    log(`${label.padEnd(10)} ${key.publicKey()} (from .env)`);
  } else {
    if (secret !== '') throw new Error(`${name} in .env is not a valid S... secret key`);
    key = Keypair.random();
    env.set({ [name]: key.secret() });
    log(`${label.padEnd(10)} ${key.publicKey()} (new testnet key, secret saved to .env)`);
  }
  try {
    await soroban.server.getAccount(key.publicKey());
  } catch {
    await fundWithFriendbot(friendbotUrl, key.publicKey());
    log('           funded by friendbot');
  }
  return key;
}

interface Deployed {
  id: string;
  hash: string;
  reused: boolean;
}

/** Deploy unless `existingId` already runs this exact wasm and passes `stillValid`. */
async function ensureContract(args: {
  soroban: Soroban;
  admin: Keypair;
  label: string;
  wasm: Uint8Array;
  existingId: string | undefined;
  force: boolean;
  stillValid: (id: string) => Promise<boolean>;
  constructorArgs: Parameters<Soroban['deploy']>[2];
}): Promise<Deployed> {
  const { soroban, admin, label, wasm, existingId, force } = args;
  const hash = wasmHash(wasm);
  if (existingId && !force) {
    const onChain = await soroban.contractWasmHash(existingId);
    if (onChain === hash && (await args.stillValid(existingId))) {
      log(`${label.padEnd(10)} ${existingId} (reused, same wasm)`);
      return { id: existingId, hash, reused: true };
    }
    const why = onChain === null ? 'not on testnet' : onChain === hash ? 'set up differently' : 'older wasm';
    // A Blend pool's oracle never changes: replacing the adapter (or the source
    // it reads) silently would leave every pool built on it behind. Ask first.
    if (onChain !== null) {
      throw new Error(
        `${label} ${existingId} in .env is ${why}. Replacing it needs a new Blend pool (the pool's oracle is immutable); run again with --force to deploy a new one and then pnpm setup:pool.`,
      );
    }
    log(`${label.padEnd(10)} ${existingId} in .env is ${why}: redeploying`);
  }
  const upload = await soroban.uploadWasm(admin, wasm, label);
  log(`${label.padEnd(10)} wasm ${hash} ${upload.uploaded ? 'uploaded' : 'already on testnet'}`);
  const id = await soroban.deploy(admin, hash, args.constructorArgs, label);
  log(`${label.padEnd(10)} deployed at ${id}`);
  return { id, hash, reused: false };
}

/** --dry-run: compare .env's contracts with the local wasm; read-only. */
async function dryRun(vars: Record<string, string | undefined>, soroban: Soroban, local: { mock: string; adapter: string }): Promise<void> {
  log('\nDry run: nothing is created, written or sent');
  for (const [label, key, hash] of [
    ['mock', 'MOCK_ORACLE_ID', local.mock],
    ['NAV mock', 'MOCK_NAV_ORACLE_ID', local.mock],
    ['adapter', 'AEGIS_ADAPTER_ID', local.adapter],
  ] as const) {
    const id = vars[key] ?? '';
    const onChain = id ? await soroban.contractWasmHash(id) : null;
    const verdict = !id ? 'not in .env: would deploy' : onChain === null ? 'in .env but not on testnet: would redeploy' : onChain === hash ? 'same wasm: would be reused' : 'older wasm: would need --force (and a new pool)';
    log(`  ${label.padEnd(9)} ${(id || '-').padEnd(56)} local ${hash.slice(0, 12)}…  ${verdict}`);
  }
  for (const k of ['ADMIN_SECRET', 'GUARDIAN_SECRET']) log(`  ${k.padEnd(16)} ${vars[k] ? 'set' : 'empty: a new funded testnet key would be generated'}`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { force: { type: 'boolean', default: false }, 'force-mock': { type: 'boolean', default: false }, 'force-nav': { type: 'boolean', default: false }, 'dry-run': { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h', default: false } },
    strict: true,
  });
  if (values.help) {
    log('Usage: node scripts/testnet/src/deploy-oracles.ts [--force] [--force-mock] [--force-nav] [--dry-run]\n--dry-run reads .env and the chain and prints what would happen; it creates no key, writes no file, sends nothing.\n--force replaces the adapter, --force-nav also the NAV mock (D17), --force-mock both mocks.\nDeploys mock-oracle (source and NAV stand-in) and aegis-adapter to testnet and writes their IDs to .env.');
    return;
  }

  const env = new EnvFile(join(ROOT, '.env'));
  if (env.ensureFrom(join(ROOT, '.env.example'))) log('Created .env from .env.example');
  const settings = testnetSettings(env.read());
  const soroban = new Soroban(settings);
  const network = await soroban.server.getNetwork();
  if (network.passphrase !== settings.passphrase) {
    throw new Error(`RPC ${settings.rpcUrl} serves "${network.passphrase}", not testnet`);
  }
  log(`Network    testnet (protocol ${network.protocolVersion}) via ${settings.rpcUrl}`);

  const mockWasm = readWasm('mock_oracle');
  const adapterWasm = readWasm('aegis_adapter');
  if (values['dry-run']) {
    await dryRun(env.read(), soroban, { mock: wasmHash(mockWasm), adapter: wasmHash(adapterWasm) });
    return;
  }
  const admin = await ensureKey(env, soroban, settings.friendbotUrl, 'ADMIN_SECRET', 'Admin');
  const guardian = await ensureKey(env, soroban, settings.friendbotUrl, 'GUARDIAN_SECRET', 'Guardian');
  if (guardian.publicKey() === admin.publicKey()) throw new Error('GUARDIAN_SECRET must differ from ADMIN_SECRET');
  const current = env.read();
  // After multisig-admin.ts the adapter's admin is the multisig account (D6).
  const adapterAdmins = [admin.publicKey(), current['MULTISIG_ADMIN_ACCOUNT']].filter((a): a is string => !!a);

  const mock = await ensureContract({
    soroban,
    admin,
    label: 'mock',
    wasm: mockWasm,
    existingId: current['MOCK_ORACLE_ID'],
    force: values['force-mock'],
    stillValid: async (id) => (await soroban.view(id, 'admin')) === admin.publicKey(),
    constructorArgs: [addressScVal(admin.publicKey()), sep40AssetScVal(MOCK_BASE), u32ScVal(MOCK_DECIMALS), u32ScVal(MOCK_RESOLUTION)],
  });
  env.set({ MOCK_ORACLE_ID: mock.id, MOCK_ORACLE_WASM_HASH: mock.hash });

  const nav = await ensureContract({
    soroban,
    admin,
    label: 'NAV mock',
    wasm: mockWasm,
    existingId: current['MOCK_NAV_ORACLE_ID'],
    force: values['force-nav'] || values['force-mock'],
    stillValid: async (id) => (await soroban.view(id, 'admin')) === admin.publicKey() && Number(await soroban.view(id, 'decimals')) === NAV_DECIMALS,
    constructorArgs: [addressScVal(admin.publicKey()), sep40AssetScVal(MOCK_BASE), u32ScVal(NAV_DECIMALS), u32ScVal(NAV_RESOLUTION)],
  });
  env.set({ MOCK_NAV_ORACLE_ID: nav.id });

  const adapter = await ensureContract({
    soroban,
    admin,
    label: 'adapter',
    wasm: adapterWasm,
    existingId: current['AEGIS_ADAPTER_ID'],
    force: values.force || !mock.reused || !nav.reused,
    stillValid: async (id) =>
      adapterAdmins.includes(String(await soroban.view(id, 'admin'))) &&
      (await soroban.view(id, 'source_oracle')) === mock.id &&
      (await soroban.view(id, 'guardian')) === guardian.publicKey() &&
      (await soroban.view(id, 'nav_oracle').catch(() => null)) === nav.id,
    // D17: Option<Address> nav_oracle: Some(address) is the address itself.
    constructorArgs: [addressScVal(admin.publicKey()), addressScVal(guardian.publicKey()), addressScVal(mock.id), addressScVal(nav.id)],
  });
  env.set({ AEGIS_ADAPTER_ID: adapter.id, AEGIS_ADAPTER_WASM_HASH: adapter.hash });

  // Read back what is on chain.
  const checks: [string, unknown, unknown][] = [
    ['mock.admin()', await soroban.view(mock.id, 'admin'), admin.publicKey()],
    ['mock.decimals()', await soroban.view(mock.id, 'decimals'), MOCK_DECIMALS],
    ['mock.resolution()', await soroban.view(mock.id, 'resolution'), MOCK_RESOLUTION],
    ['mock.base()', await soroban.view(mock.id, 'base'), ['Other', 'USD']],
    ['adapter.admin()', await soroban.view(adapter.id, 'admin'), adapter.reused ? await soroban.view(adapter.id, 'admin') : admin.publicKey()],
    ['adapter.admin() is ADMIN_SECRET or the multisig', adapterAdmins.includes(String(await soroban.view(adapter.id, 'admin'))), true],
    ['adapter.pending_admin()', await soroban.view(adapter.id, 'pending_admin'), null],
    ['adapter.source_oracle()', await soroban.view(adapter.id, 'source_oracle'), mock.id],
    ['adapter.guardian()', await soroban.view(adapter.id, 'guardian'), guardian.publicKey()],
    ['adapter.queued_source_oracle()', await soroban.view(adapter.id, 'queued_source_oracle'), null],
    ['adapter.nav_oracle()', await soroban.view(adapter.id, 'nav_oracle'), nav.id],
    ['nav.decimals()', await soroban.view(nav.id, 'decimals'), NAV_DECIMALS],
    ['nav.resolution()', await soroban.view(nav.id, 'resolution'), NAV_RESOLUTION],
    ['adapter.decimals()', await soroban.view(adapter.id, 'decimals'), MOCK_DECIMALS],
    ['adapter.base()', await soroban.view(adapter.id, 'base'), ['Other', 'USD']],
    ['adapter.assets()', await soroban.view(adapter.id, 'assets'), []],
    // D3: no config for this asset, so no price.
    ['adapter.lastprice(Other(XLM))', await soroban.view(adapter.id, 'lastprice', sep40AssetScVal({ kind: 'other', symbol: 'XLM' })), null],
    ['on-chain mock wasm', await soroban.contractWasmHash(mock.id), mock.hash],
    ['on-chain adapter wasm', await soroban.contractWasmHash(adapter.id), adapter.hash],
  ];
  log('\nOn-chain checks');
  let ok = true;
  for (const [name, got, want] of checks) {
    const pass = JSON.stringify(got) === JSON.stringify(want);
    ok &&= pass;
    log(`  ${pass ? 'ok  ' : 'FAIL'} ${name.padEnd(30)} ${JSON.stringify(got)}`);
  }

  log('\nWritten to .env');
  log(`  MOCK_ORACLE_ID=${mock.id}`);
  log(`  MOCK_NAV_ORACLE_ID=${nav.id}`);
  log(`  AEGIS_ADAPTER_ID=${adapter.id}`);
  log(`  MOCK_ORACLE_WASM_HASH=${mock.hash}`);
  log(`  AEGIS_ADAPTER_WASM_HASH=${adapter.hash}`);
  log(`\nhttps://stellar.expert/explorer/testnet/contract/${mock.id}`);
  log(`https://stellar.expert/explorer/testnet/contract/${adapter.id}`);
  if (!ok) throw new Error('On-chain checks failed');
}

main().catch((e: unknown) => {
  process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
  process.exitCode = 1;
});
