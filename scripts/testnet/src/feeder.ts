#!/usr/bin/env node
/**
 * Testnet mock feeder: keeps the mock source oracle (Guarded and Fixed assets) and the NAV mock fresh so
 * the deployed adapter keeps answering a price, then pokes the adapter.
 *
 *   node scripts/testnet/src/feeder.ts [--once] [--dry-run]
 *
 * Runs from GitHub Actions every 5 minutes (.github/workflows/testnet-feeder.yml).
 *
 * Key: FEEDER_SECRET (process env or .env). That key must be the ADMIN of the two
 * mock oracles and nothing else: no adapter, pool or pool-guard role (see
 * transfer-mock-admin.ts). `poke` needs no auth; the feeder only pays its fee.
 * Contract ids come from artifacts/deployment.json (public identifiers), so CI
 * needs the one secret only.
 *
 * Exit codes: 0 done, 1 a write failed, 2 bad input or the read failed.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { i128, u64 } from './blend.ts';
import { REPO_ROOT } from './cli.ts';
import { EnvFile } from './env-file.ts';
import { planFeed } from './feeder-core.ts';
import { errorText } from './retry.ts';
import { Soroban, sep40AssetScVal, testnetSettings } from './soroban.ts';
import { asConfig, asPrice } from './status.ts';

/** status.ts calls a Fixed asset's source quote stale after 1 h (FIXED_PEG_UNMONITORED). */
const PEG_QUOTE_MAX_AGE_SECS = 3600;

const log = (msg: string) => process.stdout.write(`${msg}\n`);

interface Deployment {
  contracts: Record<string, { id: string } | undefined>;
}

function deploymentIds(root: string): { adapter: string; source: string; nav: string | null } {
  const d = JSON.parse(readFileSync(join(root, 'artifacts', 'deployment.json'), 'utf8')) as Deployment;
  const id = (k: string) => d.contracts[k]?.id ?? null;
  const [adapter, source] = [id('aegisAdapter'), id('mockSourceOracle')];
  if (!adapter || !source) throw new Error('artifacts/deployment.json has no aegisAdapter or mockSourceOracle');
  return { adapter, source, nav: id('mockNavOracle') };
}

async function ledgerTime(soroban: Soroban): Promise<number> {
  const latest = await soroban.server.getLatestLedger();
  const page = await soroban.server.getLedgers({ startLedger: latest.sequence, pagination: { limit: 1 } });
  const t = Number(page.ledgers[0]?.ledgerCloseTime);
  if (!Number.isSafeInteger(t) || t <= 0) throw new Error(`RPC gave no close time for ledger ${latest.sequence}`);
  return t;
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { once: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) {
    log('Usage: node scripts/testnet/src/feeder.ts [--once] [--dry-run]   (FEEDER_SECRET = admin of the mock oracles)');
    return 0;
  }
  const envPath = join(REPO_ROOT, '.env');
  const fileVars = existsSync(envPath) ? new EnvFile(envPath).read() : {};
  const env: Record<string, string | undefined> = {
    STELLAR_NETWORK: 'testnet',
    NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
    RPC_URL: 'https://soroban-testnet.stellar.org',
    FRIENDBOT_URL: 'https://friendbot.stellar.org',
    ...fileVars,
    ...process.env,
  };
  const secret = env['FEEDER_SECRET'] ?? '';
  if (!StrKey.isValidEd25519SecretSeed(secret)) {
    process.stderr.write('FEEDER_SECRET must be a valid S... testnet secret key (the mock oracles\' admin)\n');
    return 2;
  }
  const key = Keypair.fromSecret(secret);
  const ids = deploymentIds(REPO_ROOT);
  const soroban = new Soroban(testnetSettings(env));
  const dry = values['dry-run'] === true;

  const now = await ledgerTime(soroban);
  const adapterDecimals = Number(await soroban.view(ids.adapter, 'decimals'));
  const sourceOnChain = String(await soroban.view(ids.adapter, 'source_oracle'));
  if (sourceOnChain !== ids.source) {
    process.stderr.write(`the adapter reads ${sourceOnChain}, not the mock ${ids.source} of artifacts/deployment.json: nothing written\n`);
    return 2;
  }
  for (const [label, id] of [['source mock', ids.source], ['NAV mock', ids.nav]] as const) {
    if (id && String(await soroban.view(id, 'admin')) !== key.publicKey()) {
      process.stderr.write(`${label} ${id}: admin is ${String(await soroban.view(id, 'admin'))}, not the feeder key ${key.publicKey()} (run transfer-mock-admin.ts)\n`);
      return 2;
    }
  }
  const sourceDecimals = Number(await soroban.view(ids.source, 'decimals'));
  const navDecimals = ids.nav ? Number(await soroban.view(ids.nav, 'decimals')) : 0;
  const navOracle = ids.nav ? await soroban.view(ids.adapter, 'nav_oracle').catch(() => null) : null;

  let failed = false;
  const tokens = ((await soroban.view(ids.adapter, 'assets')) as unknown[]).map((x) => (Array.isArray(x) && x[0] === 'Stellar' ? String(x[1]) : null)).filter((x): x is string => x !== null);
  log(`${new Date(now * 1000).toISOString()}  feeder ${key.publicKey()}${dry ? ' (dry run)' : ''}`);
  for (const token of tokens) {
    const asset = sep40AssetScVal({ kind: 'stellar', address: token });
    const cfg = asConfig(await soroban.view(ids.adapter, 'asset_config', asset));
    if (!cfg) continue;
    // A Fixed asset (USDC) never reads the source for its answer; the source quote only lets the monitor watch the peg.
    const fixed = cfg.mode === 'Fixed';
    const targets: { label: string; oracle: string; decimals: number; maxAge: number }[] = [
      { label: fixed ? 'source (peg quote)' : 'source', oracle: ids.source, decimals: sourceDecimals, maxAge: fixed ? Math.min(cfg.max_age_secs, PEG_QUOTE_MAX_AGE_SECS) : cfg.max_age_secs },
    ];
    if (!fixed && ids.nav && cfg.nav && navOracle === ids.nav) targets.push({ label: 'NAV', oracle: ids.nav, decimals: navDecimals, maxAge: cfg.nav.nav_max_age_secs });
    for (const t of targets) {
      const last = asPrice(await soroban.view(t.oracle, 'lastprice', asset).catch(() => null));
      const d = planFeed(cfg.ref_price, last, 10n ** BigInt(adapterDecimals - t.decimals), t.maxAge, now);
      if (d.action === 'skip' || d.price === null) {
        log(`  ${t.label}: skip (${d.reason})`);
        continue;
      }
      if (dry) {
        log(`  ${t.label}: would write ${d.price} @ ${now} (${d.reason})`);
        continue;
      }
      try {
        const { hash } = await soroban.invoke(key, t.oracle, 'set_price', [asset, i128(d.price), u64(now)], `${t.label} set_price`);
        log(`  ${t.label}: wrote ${d.price} @ ${now} (${d.reason}; tx ${hash})`);
      } catch (e) {
        failed = true;
        log(`  ${t.label}: write failed: ${errorText(e, 300)}`);
      }
    }
    if (dry || fixed) continue;
    try {
      const { hash } = await soroban.invoke(key, ids.adapter, 'poke', [asset], 'poke');
      log(`  poke: ok (tx ${hash})`);
    } catch (e) {
      failed = true;
      log(`  poke failed: ${errorText(e, 300)}`);
    }
  }
  return failed ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    process.stderr.write(`feeder: ${errorText(e, 400)}\n`);
    process.exit(2);
  },
);
