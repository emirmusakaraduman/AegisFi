#!/usr/bin/env node
/**
 * Keeper for the AegisFi adapter on TESTNET: keeps the stored last good price
 * fresh by calling `poke(asset)` (D15).
 *
 *   node scripts/testnet/src/keeper.ts [--interval 300] [--refresh 300] [--once] [--dry-run] [--mock-feed]
 *   pnpm keeper          (root; runs until stopped)
 *   pnpm keeper --once   (one round, for cron / Task Scheduler)
 *
 * Why: above the hard band the adapter answers its stored last good price when
 * the window holds no in-band record. Since D16 only `poke` writes that price
 * (`lastprice` is read-only). Without a keeper it ages, and a pump held past
 * the window is answered with the cap.
 *
 * --mock-feed (testnet demo only): the mock oracle has no feeder, so the
 * adapter answers None once its price is older than max_age_secs. With this
 * flag each round first re-writes the mock's current price with the ledger
 * time, signed by ADMIN_SECRET (the mock's admin), when the adapter's source
 * is MOCK_ORACLE_ID and the price is older than half of max_age_secs (and, D17,
 * the NAV mock MOCK_NAV_ORACLE_ID at ref_price when older than half of
 * nav_max_age_secs). Each round
 * the keeper reads every Guarded asset's source price and `last_good_price`,
 * and pokes only where a poke would store a newer record and the stored one is
 * at least `--refresh` seconds old (keeper-core.ts `planPokes`). `poke` needs no
 * auth: the keeper key only pays the fee.
 *
 * Key: KEEPER_SECRET in .env. If it is empty, a fresh testnet key is generated,
 * saved to .env (git-ignored) and funded by friendbot. Secrets are never printed.
 *
 * Exit codes (--once): 0 done, 1 a poke failed or a stored price is missing or
 * old and could not be refreshed, 2 bad input or the read failed.
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Contract, Keypair, StrKey } from '@stellar/stellar-sdk';
import { pingHeartbeat, writeHeartbeat } from './heartbeat.ts';
import { signerFromEnv, type Signer } from './signer.ts';
import { ensureFunded, ensureKey, loadEnv } from './cli.ts';
import type { EnvFile } from './env-file.ts';
import { DEFAULT_KEEPER_THRESHOLDS, formatDecision, guardExtendDue, planPokes, type KeeperAssetInput, type KeeperThresholds } from './keeper-core.ts';
import { i128, u64 } from './blend.ts';
import { acquireLock } from './lock.ts';
import { TimeoutError, errorText, withTimeout } from './retry.ts';
import { Soroban, sep40AssetScVal, testnetSettings } from './soroban.ts';
import { asConfig, asPrice, stateGuard } from './status.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIN_INTERVAL_SECS = 30;
/** A round (reads, pokes, waiting for confirmations) that takes longer than this is hung. */
export const ROUND_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_LOCK_FILE = join(ROOT, 'scripts', 'testnet', 'deployments', 'keeper.local.lock');
export const DEFAULT_HEARTBEAT_FILE = join(ROOT, 'scripts', 'testnet', 'deployments', 'keeper-heartbeat.local.json');

const USAGE = `Usage: node scripts/testnet/src/keeper.ts [options]
  --adapter <C...>     adapter contract (default: AEGIS_ADAPTER_ID)
  --guard <C...>       pool guard whose TTL the keeper keeps up (default: AEGIS_POOL_GUARD_ID or the deployment state; none: skipped)
  --interval <secs>    seconds between rounds (default: AEGIS_KEEPER_INTERVAL_SECS or 300, minimum ${MIN_INTERVAL_SECS})
  --refresh <secs>     poke when the stored price is at least this old (default: AEGIS_KEEPER_REFRESH_SECS or ${DEFAULT_KEEPER_THRESHOLDS.refreshSecs})
  --once               one round, then exit (for cron or Task Scheduler)
  --dry-run            decide and print, send nothing
  --heartbeat <file>   write a heartbeat here after every round (default: scripts/testnet/deployments/keeper-heartbeat.local.json; 'none' turns it off).
                       AEGIS_KEEPER_HEARTBEAT_URL, if set, is pinged too (a dead man's switch; <url>/fail on a failed round)
  --mock-feed          testnet demo: keep the mock oracle's price fresh first (ADMIN_SECRET, MOCK_ORACLE_ID)
Exit codes (--once): 0 done, 1 a poke failed or a stored price is missing or old, 2 bad input or the read failed.`;

const log = (msg: string) => process.stdout.write(`${msg}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function keeperKey(env: EnvFile, soroban: Soroban, friendbotUrl: string): Promise<Signer> {
  // A key that stays outside this process (KEEPER_SIGNER_COMMAND + KEEPER_PUBLIC_KEY, see signer.ts) wins over KEEPER_SECRET.
  const external = signerFromEnv({ ...env.read(), ...process.env }, 'KEEPER');
  if (external && !StrKey.isValidEd25519SecretSeed(process.env['KEEPER_SECRET'] || '') && (process.env['KEEPER_SIGNER_COMMAND'] || env.read()['KEEPER_SIGNER_COMMAND'])) {
    if (!(await soroban.server.getAccount(external.publicKey()).then(() => true, () => false))) throw new Error(`the keeper account ${external.publicKey()} does not exist on the network: fund it first`);
    log(`keeper key ${external.publicKey()} (external signer)`);
    return external;
  }
  // The process environment wins over .env (CI, a service manager).
  const { key, created } = ensureKey(env, 'KEEPER_SECRET', { preferProcessEnv: true });
  if (created) log(`keeper key ${key.publicKey()} (new testnet key, secret saved to .env)`);
  if (await ensureFunded(soroban, friendbotUrl, key.publicKey(), { onRetry: (e, n) => log(`  friendbot busy (${errorText(e, 80)}), retry ${n}`) })) {
    log(`keeper key ${key.publicKey()} funded by friendbot`);
  }
  return key;
}

async function ledgerTime(soroban: Soroban): Promise<number> {
  const latest = await soroban.server.getLatestLedger();
  const page = await soroban.server.getLedgers({ startLedger: latest.sequence, pagination: { limit: 1 } });
  const t = Number(page.ledgers[0]?.ledgerCloseTime);
  if (!Number.isSafeInteger(t) || t <= 0) throw new Error(`RPC gave no close time for ledger ${latest.sequence}`);
  return t;
}

async function readAssets(soroban: Soroban, adapterId: string): Promise<KeeperAssetInput[]> {
  const source = String(await soroban.view(adapterId, 'source_oracle'));
  const list = (await soroban.view(adapterId, 'assets')) as unknown[];
  const tokens = list.map((x) => (Array.isArray(x) && x[0] === 'Stellar' ? String(x[1]) : null)).filter((x): x is string => x !== null);
  return Promise.all(
    tokens.map(async (token) => {
      const asset = sep40AssetScVal({ kind: 'stellar', address: token });
      const [config, lastGood, symbol] = await Promise.all([
        soroban.view(adapterId, 'asset_config', asset),
        soroban.view(adapterId, 'last_good_price', asset),
        soroban.view(token, 'symbol').catch(() => token.slice(0, 8)),
      ]);
      const cfg = asConfig(config);
      const sourcePrice = cfg?.mode === 'Guarded' ? asPrice(await soroban.view(source, 'lastprice', asset).catch(() => null)) : null;
      return { asset: token, label: typeof symbol === 'string' && symbol ? symbol : token.slice(0, 8), config: cfg, sourcePrice, lastGood: asPrice(lastGood) };
    }),
  );
}

/** --mock-feed: re-write each Guarded asset's mock price with the ledger time when it is getting old. */
async function feedMock(soroban: Soroban, adapterId: string, mockId: string, mockAdmin: Keypair, navId: string): Promise<void> {
  if (String(await soroban.view(adapterId, 'source_oracle')) !== mockId) {
    log('  mock feed: the adapter does not read MOCK_ORACLE_ID; nothing written');
    return;
  }
  const now = await ledgerTime(soroban);
  for (const a of await readAssets(soroban, adapterId)) {
    if (!a.config || a.config.mode !== 'Guarded') continue;
    const age = a.sourcePrice ? now - a.sourcePrice.timestamp : null;
    if (age !== null && age < a.config.max_age_secs / 2) continue;
    // Keep whatever price the demo set; with none, the reference price.
    const price = a.sourcePrice?.price ?? a.config.ref_price;
    const { hash } = await soroban.invoke(mockAdmin, mockId, 'set_price', [sep40AssetScVal({ kind: 'stellar', address: a.asset }), i128(price), u64(now)], `mock set_price ${a.label}`);
    log(`  mock feed: ${a.label} ${price} @ ${now} (was ${age === null ? 'none' : `${age} s old`}, tx ${hash})`);
  }
  await feedNavMock(soroban, adapterId, navId, mockAdmin, now);
}

/**
 * D17, testnet demo: the NAV mock (MOCK_NAV_ORACLE_ID, the adapter's NAV oracle)
 * has no feeder either. Keep each NAV-checked asset's NAV at its ref_price,
 * rewritten when older than half of nav_max_age_secs.
 */
async function feedNavMock(soroban: Soroban, adapterId: string, navId: string, mockAdmin: Keypair, now: number): Promise<void> {
  const navOracle = await soroban.view(adapterId, 'nav_oracle').catch(() => null);
  if (!navId || navOracle !== navId) return;
  const [adapterDecimals, navDecimals] = [Number(await soroban.view(adapterId, 'decimals')), Number(await soroban.view(navId, 'decimals'))];
  for (const a of await readAssets(soroban, adapterId)) {
    if (!a.config?.nav) continue;
    const asset = sep40AssetScVal({ kind: 'stellar', address: a.asset });
    const last = asPrice(await soroban.view(navId, 'lastprice', asset).catch(() => null));
    if (last && now - last.timestamp < a.config.nav.nav_max_age_secs / 2) continue;
    const price = a.config.ref_price / 10n ** BigInt(adapterDecimals - navDecimals);
    const { hash } = await soroban.invoke(mockAdmin, navId, 'set_price', [asset, i128(price), u64(now)], `NAV mock set_price ${a.label}`);
    log(`  NAV feed: ${a.label} ${price} @ ${now} (tx ${hash})`);
  }
}

/** Extend the pool guard's instance TTL when it is running low (anyone can call `extend_ttl`). */
async function keepGuardAlive(soroban: Soroban, guardId: string, key: Signer | null): Promise<boolean> {
  try {
    const [latest, res] = await Promise.all([soroban.server.getLatestLedger(), soroban.server.getLedgerEntries(new Contract(guardId).getFootprint())]);
    const liveUntil = res.entries[0]?.liveUntilLedgerSeq ?? null;
    if (!guardExtendDue(liveUntil, latest.sequence)) return true;
    if (!key) {
      log(`  pool guard ${guardId}: TTL is low, would extend (dry run)`);
      return true;
    }
    const { hash } = await soroban.invoke(key, guardId, 'extend_ttl', [], 'extend pool guard TTL');
    log(`  pool guard ${guardId}: TTL extended (tx ${hash})`);
    return true;
  } catch (e) {
    log(`  pool guard TTL extend failed: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`);
    return false;
  }
}

/** One round: read, decide, poke. `ok` is true when nothing needs attention. */
async function round(soroban: Soroban, adapterId: string, key: Signer | null, t: KeeperThresholds, mock: { id: string; admin: Keypair; navId: string } | null = null, guardId: string | null = null): Promise<{ ok: boolean; pokes: number }> {
  let ok = true;
  let pokes = 0;
  if (guardId && !(await keepGuardAlive(soroban, guardId, key))) ok = false;
  if (mock && key) {
    // A failing demo feed must not skip the pokes of this round.
    try {
      await feedMock(soroban, adapterId, mock.id, mock.admin, mock.navId);
    } catch (e) {
      ok = false;
      log(`  mock feed failed: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`);
    }
  }
  const [now, assets] = await Promise.all([ledgerTime(soroban), readAssets(soroban, adapterId)]);
  const decisions = planPokes(assets, now, t);
  log(`${new Date(now * 1000).toISOString()}  adapter ${adapterId}`);
  for (const d of decisions) {
    log(`  ${formatDecision(d)}`);
    if (d.warn) ok = false;
    if (d.action !== 'poke' || !key) continue;
    try {
      const { hash, value } = await soroban.invoke(key, adapterId, 'poke', [sep40AssetScVal({ kind: 'stellar', address: d.asset })], `poke ${d.label}`);
      pokes++;
      const stored = asPrice(await soroban.view(adapterId, 'last_good_price', sep40AssetScVal({ kind: 'stellar', address: d.asset })));
      log(`           poked (tx ${hash}): answered ${JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}, stored ${stored ? `${stored.price} @ ${stored.timestamp}` : 'none'}`);
    } catch (e) {
      ok = false;
      log(`           poke failed: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`);
    }
  }
  return { ok, pokes };
}

/** One round plus its heartbeat (file and ping). A thrown read error is a failed beat too. */
export async function beat(
  file: string | null,
  url: string | null,
  roundNo: number,
  run: () => Promise<{ ok: boolean; pokes: number }>,
  roundTimeoutMs: number = ROUND_TIMEOUT_MS,
): Promise<{ ok: boolean; error: string | null; timedOut: boolean }> {
  let res: { ok: boolean; pokes: number } = { ok: false, pokes: 0 };
  let error: string | null = null;
  let timedOut = false;
  try {
    // Watchdog: a hung call must not freeze the loop and its heartbeat.
    res = await withTimeout(run(), roundTimeoutMs, `round ${roundNo}`);
  } catch (e) {
    error = errorText(e, 200);
    timedOut = e instanceof TimeoutError;
  }
  if (file) {
    try {
      writeHeartbeat(file, { at: new Date().toISOString(), round: roundNo, ok: res.ok, pokes: res.pokes, error });
    } catch (e) {
      log(`  heartbeat file not written: ${errorText(e, 120)}`);
    }
  }
  if (url) await pingHeartbeat(url, res.ok);
  return { ok: res.ok, error, timedOut };
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      adapter: { type: 'string' },
      guard: { type: 'string' },
      interval: { type: 'string' },
      refresh: { type: 'string' },
      once: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      'mock-feed': { type: 'boolean' },
      heartbeat: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    log(USAGE);
    return 0;
  }
  const envFile = loadEnv(ROOT);
  const env = { ...envFile.read(), ...process.env };
  const adapterId = values.adapter ?? env['AEGIS_ADAPTER_ID'];
  if (!adapterId || !StrKey.isValidContract(adapterId)) {
    process.stderr.write(`--adapter (or AEGIS_ADAPTER_ID) must be a contract address (C...)\n${USAGE}\n`);
    return 2;
  }
  const guardId = values.guard ?? env['AEGIS_POOL_GUARD_ID'] ?? stateGuard(env['AEGIS_POOL_ID'] ?? null);
  if (guardId && !StrKey.isValidContract(guardId)) {
    process.stderr.write(`--guard (or AEGIS_POOL_GUARD_ID) must be a contract address (C...)\n${USAGE}\n`);
    return 2;
  }
  const interval = Number(values.interval ?? env['AEGIS_KEEPER_INTERVAL_SECS'] ?? 300);
  const refresh = Number(values.refresh ?? env['AEGIS_KEEPER_REFRESH_SECS'] ?? DEFAULT_KEEPER_THRESHOLDS.refreshSecs);
  if (!Number.isFinite(interval) || interval < MIN_INTERVAL_SECS || !Number.isFinite(refresh) || refresh < 0) {
    process.stderr.write(`--interval must be ≥ ${MIN_INTERVAL_SECS} and --refresh ≥ 0\n${USAGE}\n`);
    return 2;
  }
  // One keeper per key: a dry run sends nothing and needs no lock.
  const release = values['dry-run'] ? () => {} : acquireLock(DEFAULT_LOCK_FILE);
  process.on('exit', release);
  try {
    return await run(values, { env, envFile, adapterId, guardId, interval, refresh });
  } finally {
    release();
  }
}

type KeeperArgs = { 'dry-run'?: boolean; 'mock-feed'?: boolean; once?: boolean; heartbeat?: string };

async function run(
  values: KeeperArgs,
  c: { env: Record<string, string | undefined>; envFile: EnvFile; adapterId: string; guardId: string | null | undefined; interval: number; refresh: number },
): Promise<number> {
  const { env, envFile, adapterId, guardId, interval, refresh } = c;
  const settings = testnetSettings(env);
  const soroban = new Soroban(settings);
  const key = values['dry-run'] ? null : await keeperKey(envFile, soroban, settings.friendbotUrl);
  const hbArg = values.heartbeat ?? DEFAULT_HEARTBEAT_FILE;
  const hbFile = values['dry-run'] || hbArg === 'none' ? null : hbArg;
  const hbUrl = env['AEGIS_KEEPER_HEARTBEAT_URL'] || null;
  if (hbUrl && !/^https:\/\//.test(hbUrl)) {
    process.stderr.write('AEGIS_KEEPER_HEARTBEAT_URL must be an https:// URL\n');
    return 2;
  }
  const t: KeeperThresholds = { ...DEFAULT_KEEPER_THRESHOLDS, refreshSecs: refresh };
  let mock: { id: string; admin: Keypair; navId: string } | null = null;
  if (values['mock-feed']) {
    const id = env['MOCK_ORACLE_ID'] ?? '';
    const secret = env['ADMIN_SECRET'] ?? '';
    if (!StrKey.isValidContract(id) || !StrKey.isValidEd25519SecretSeed(secret)) {
      process.stderr.write(`--mock-feed needs MOCK_ORACLE_ID and ADMIN_SECRET in .env
${USAGE}
`);
      return 2;
    }
    mock = { id, admin: Keypair.fromSecret(secret), navId: env['MOCK_NAV_ORACLE_ID'] ?? '' };
  }
  if (values.once) {
    const r = await beat(hbFile, hbUrl, 1, () => round(soroban, adapterId, key, t, mock, guardId || null));
    if (r.error) log(`  read failed: ${r.error}`);
    return r.ok ? 0 : r.error ? 2 : 1;
  }
  log(`keeper: every ${interval} s, refresh at ${refresh} s${key ? '' : ' (dry run)'}; Ctrl+C to stop`);
  // Finish the round in progress, then leave: no half-sent poke on Ctrl+C or a service stop.
  let stopping = false;
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { stopping = true; log(`keeper: ${sig}, stopping after this round`); });
  let failures = 0;
  let roundNo = 0;
  while (!stopping) {
    const r = await beat(hbFile, hbUrl, ++roundNo, () => round(soroban, adapterId, key, t, mock, guardId || null));
    if (r.timedOut) {
      // The hung round may still be sending: leave and let the supervisor restart, never overlap.
      log(`  ${r.error}; stopping (restart the keeper)`);
      return 2;
    }
    if (r.error === null) failures = 0;
    else {
      failures++;
      log(`  read failed (${failures} in a row): ${r.error}`);
      if (failures === 5) log('  WARNING: five rounds in a row failed; the stored price is ageing. Check RPC_URL and the network.');
    }
    for (let waited = 0; waited < interval * 1000 && !stopping; waited += 500) await sleep(500);
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`keeper: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(2);
    },
  );
}
