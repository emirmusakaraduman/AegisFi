#!/usr/bin/env node
/**
 * Testnet mock feeder: keeps the mock source oracle (Guarded and Fixed assets) and the NAV mock fresh so
 * the deployed adapter keeps answering a price, then pokes the adapter.
 *
 *   node scripts/testnet/src/feeder.ts [--once] [--dry-run]
 *
 * Runs from GitHub Actions every 5 minutes (.github/workflows/testnet-feeder.yml). The feeding
 * itself is feed.ts, shared with the web server's on-demand feeding.
 *
 * Key: FEEDER_SECRET (process env or .env). That key must be the ADMIN of the two
 * mock oracles and nothing else: no adapter, pool or pool-guard role (see
 * transfer-mock-admin.ts). `poke` needs no auth; the feeder only pays its fee.
 * Contract ids come from artifacts/deployment.json (public identifiers), so CI
 * needs the one secret only.
 *
 * Exit codes: 0 done, 1 a write failed, 2 bad input or the read failed.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { REPO_ROOT } from './cli.ts';
import { EnvFile } from './env-file.ts';
import { checkFeederSetup, deploymentIds, ledgerTime, runFeed } from './feed.ts';
import { errorText } from './retry.ts';
import { Soroban, testnetSettings } from './soroban.ts';

const log = (msg: string) => process.stdout.write(`${msg}\n`);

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

  const problem = await checkFeederSetup(soroban, key, ids);
  if (problem) {
    process.stderr.write(`${problem}\n`);
    return 2;
  }
  const now = await ledgerTime(soroban);
  log(`${new Date(now * 1000).toISOString()}  feeder ${key.publicKey()}${dry ? ' (dry run)' : ''}`);
  const { failed } = await runFeed(soroban, key, ids, { dry, log, now });
  return failed ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    process.stderr.write(`feeder: ${errorText(e, 400)}\n`);
    process.exit(2);
  },
);
