#!/usr/bin/env node
/**
 * Hands the admin of the two TESTNET mock oracles (source and NAV) to a separate
 * feeder key, so the key that sits in GitHub Secrets can write mock prices and
 * nothing else. The feeder has no role on the adapter, the pool-guard or the pool.
 *
 *   node scripts/testnet/src/transfer-mock-admin.ts [--dry-run]
 *
 * 1. FEEDER_SECRET in .env empty: a fresh testnet key is generated, saved to .env
 *    (never printed) and funded by friendbot.
 * 2. Per mock oracle, signed by the current admin (ADMIN_SECRET): set_admin(feeder).
 * 3. Signed by the feeder: accept_admin. Two steps, so a wrong address locks nothing.
 *
 * Idempotent: a mock whose admin already is the feeder is skipped. Afterwards
 * `keeper --mock-feed` (which signs with ADMIN_SECRET) no longer works; the feeder does that job.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { ensureFunded, ensureKey, loadEnv, REPO_ROOT } from './cli.ts';
import { errorText } from './retry.ts';
import { addressScVal, Soroban, testnetSettings } from './soroban.ts';

const log = (msg: string) => process.stdout.write(`${msg}\n`);

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean' } } });
  const envFile = loadEnv(REPO_ROOT);
  const env = { ...envFile.read(), ...process.env };
  const adminSecret = env['ADMIN_SECRET'] ?? '';
  if (!StrKey.isValidEd25519SecretSeed(adminSecret)) throw new Error('ADMIN_SECRET (the current mock admin) must be set in .env');
  const admin = Keypair.fromSecret(adminSecret);
  const d = JSON.parse(readFileSync(join(REPO_ROOT, 'artifacts', 'deployment.json'), 'utf8')) as { contracts: Record<string, { id: string } | undefined> };
  const mocks = (['mockSourceOracle', 'mockNavOracle'] as const).map((k) => d.contracts[k]?.id).filter((x): x is string => !!x);
  const settings = testnetSettings(env);
  const soroban = new Soroban(settings);

  const { key: feeder, created } = ensureKey(envFile, 'FEEDER_SECRET');
  if (feeder.publicKey() === admin.publicKey()) throw new Error('FEEDER_SECRET must differ from ADMIN_SECRET');
  log(`feeder ${feeder.publicKey()}${created ? ' (new testnet key, secret saved to .env as FEEDER_SECRET)' : ''}`);
  if (values['dry-run']) log('dry run: nothing is sent (the key above is only saved if it was new)');
  else if (await ensureFunded(soroban, settings.friendbotUrl, feeder.publicKey())) log('  funded by friendbot');

  for (const id of mocks) {
    const current = String(await soroban.view(id, 'admin'));
    if (current === feeder.publicKey()) {
      log(`${id}: admin already is the feeder`);
      continue;
    }
    if (current !== admin.publicKey()) throw new Error(`${id}: admin is ${current}, neither ADMIN_SECRET's key nor the feeder`);
    if (values['dry-run']) {
      log(`${id}: would set_admin(feeder) then accept_admin`);
      continue;
    }
    const pending = await soroban.view(id, 'pending_admin').catch(() => null);
    if (pending !== feeder.publicKey()) await soroban.invoke(admin, id, 'set_admin', [addressScVal(feeder.publicKey())], 'mock set_admin');
    await soroban.invoke(feeder, id, 'accept_admin', [], 'mock accept_admin');
    log(`${id}: admin is now the feeder (${String(await soroban.view(id, 'admin'))})`);
  }
  log('Next: add the secret to GitHub as TESTNET_FEEDER_SECRET (README, "Testnet feeder").');
  return 0;
}

main().then(
  (c) => process.exit(c),
  (e: unknown) => {
    process.stderr.write(`transfer-mock-admin: ${errorText(e, 400)}\n`);
    process.exit(2);
  },
);
