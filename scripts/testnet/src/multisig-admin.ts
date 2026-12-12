#!/usr/bin/env node
/**
 * Hand the aegis-adapter's admin role to an M-of-N multisig account (D6).
 * TESTNET only.
 *
 *   node scripts/testnet/src/multisig-admin.ts --signers 3 --threshold 2
 *
 * 1. Creates the multisig account unless `.env` already has one: a fresh
 *    account funded by friendbot, N new signer keys of weight 1, all
 *    thresholds M, master weight 0. Secrets go only to `.env` (never printed).
 * 2. Checks the account on Horizon (signers, weights, thresholds).
 * 3. `set_admin(multisig)`, signed by the current admin (`ADMIN_SECRET`).
 * 4. `accept_admin()` with the multisig as transaction source, signed by M of
 *    its N keys: the adapter only changes hands once the multisig has proven
 *    it can sign.
 * 5. Reads back `admin()` and `pending_admin()`.
 *
 * The mock oracle keeps the single `ADMIN_SECRET` key: it is a testnet price
 * feed that tests rewrite constantly, not the trust root of a pool.
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Contract, Keypair, StrKey } from '@stellar/stellar-sdk';
import { EnvFile } from './env-file.ts';
import { multisigProblems, multisigSetOptionsOps, parseSignerSecrets, validateMultisigPlan, type HorizonAccount } from './multisig.ts';
import { fundWithFriendbot, withRetry } from './retry.ts';
import { Soroban, addressScVal, testnetSettings } from './soroban.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function log(msg: string): void {
  process.stdout.write(`${msg}\n`);
}

async function friendbot(url: string, account: string): Promise<void> {
  await fundWithFriendbot(url, account);
}

async function horizonAccount(horizonUrl: string, id: string): Promise<HorizonAccount> {
  const res = await withRetry(() => fetch(`${horizonUrl.replace(/\/+$/, '')}/accounts/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(30_000) }));
  if (!res.ok) throw new Error(`Horizon /accounts/${id}: HTTP ${res.status}`);
  return (await res.json()) as HorizonAccount;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      signers: { type: 'string', default: '3' },
      threshold: { type: 'string', default: '2' },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
  });
  if (values.help) {
    log('Usage: node scripts/testnet/src/multisig-admin.ts [--signers N] [--threshold M] [--dry-run]\n--dry-run reads .env, Horizon and the adapter, and prints the plan; nothing is generated, saved or sent.\nMoves the aegis-adapter admin to an M-of-N testnet multisig account (default 2 of 3).');
    return;
  }

  const env = new EnvFile(join(ROOT, '.env'));
  const vars = env.read();
  const settings = testnetSettings(vars);
  const horizonUrl = vars['HORIZON_URL'];
  if (!horizonUrl || !horizonUrl.includes('testnet')) throw new Error('HORIZON_URL must be the testnet Horizon');
  const soroban = new Soroban(settings);
  const network = await soroban.server.getNetwork();
  if (network.passphrase !== settings.passphrase) throw new Error(`RPC serves "${network.passphrase}", not testnet`);

  const adapterId = vars['AEGIS_ADAPTER_ID'] ?? '';
  if (!StrKey.isValidContract(adapterId)) throw new Error('AEGIS_ADAPTER_ID is not set: run deploy-oracles.ts first');
  try {
    await soroban.view(adapterId, 'pending_admin');
  } catch {
    throw new Error(`${adapterId} has no two-step admin transfer (older wasm): redeploy with deploy-oracles.ts --force`);
  }

  if (values['dry-run']) {
    const existing = vars['MULTISIG_ADMIN_ACCOUNT'] ?? '';
    const admin = String(await soroban.view(adapterId, 'admin'));
    log('Dry run: nothing is generated, saved or sent');
    log(`Adapter    ${adapterId} admin ${admin}`);
    if (existing === '') {
      const plan = validateMultisigPlan({ signers: Number(values.signers), threshold: Number(values.threshold) });
      log(`Would create a funded multisig account with ${plan.signers} signers, threshold ${plan.threshold}, then set_admin + accept_admin.`);
    } else if (admin === existing) {
      log(`The multisig ${existing} is already the admin: nothing to do.`);
    } else {
      log(`Multisig ${existing} is in .env but is not the admin yet: would run set_admin and accept_admin.`);
    }
    return;
  }

  // --- 1. The multisig account -------------------------------------------------
  let multisig = vars['MULTISIG_ADMIN_ACCOUNT'] ?? '';
  let signerSecrets = parseSignerSecrets(vars['MULTISIG_SIGNER_SECRETS']);
  let threshold: number;
  if (multisig === '') {
    const plan = validateMultisigPlan({ signers: Number(values.signers), threshold: Number(values.threshold) });
    threshold = plan.threshold;
    const account = Keypair.random();
    const signers = Array.from({ length: plan.signers }, () => Keypair.random());
    signerSecrets = signers.map((k) => k.secret());
    // Save the keys before anything happens on chain, so a failure cannot lose them.
    env.set({
      MULTISIG_ADMIN_ACCOUNT: account.publicKey(),
      MULTISIG_THRESHOLD: String(threshold),
      MULTISIG_SIGNER_SECRETS: signerSecrets.join(','),
    });
    multisig = account.publicKey();
    log(`Multisig   ${multisig} (new, ${threshold} of ${plan.signers}; signer secrets saved to .env)`);
    await friendbot(settings.friendbotUrl, multisig);
    log('           funded by friendbot');
    const ops = multisigSetOptionsOps(signers.map((k) => k.publicKey()), threshold);
    const { hash } = await soroban.submitClassic(multisig, [account], ops, 'multisig set_options');
    log(`           signers and thresholds set (tx ${hash})`);
  } else {
    if (!StrKey.isValidEd25519PublicKey(multisig)) throw new Error('MULTISIG_ADMIN_ACCOUNT is not a G... account');
    threshold = Number(vars['MULTISIG_THRESHOLD']);
    log(`Multisig   ${multisig} (from .env, ${threshold} of ${signerSecrets.length})`);
  }
  const signerKeys = signerSecrets.map((s) => Keypair.fromSecret(s));

  // --- 2. Check it on Horizon -----------------------------------------------------
  const problems = multisigProblems(await horizonAccount(horizonUrl, multisig), signerKeys.map((k) => k.publicKey()), threshold);
  if (problems.length > 0) throw new Error(`Multisig account is not set up as expected:\n  ${problems.join('\n  ')}`);
  log(`           Horizon: master weight 0, ${signerKeys.length} signers of weight 1, thresholds ${threshold}/${threshold}/${threshold}`);

  // --- 3 and 4. Propose, then accept with M signatures ----------------------------
  const current = await soroban.view(adapterId, 'admin');
  if (current === multisig) {
    log(`Adapter    ${adapterId} admin is already the multisig`);
  } else {
    const adminSecret = vars['ADMIN_SECRET'] ?? '';
    if (!StrKey.isValidEd25519SecretSeed(adminSecret)) throw new Error('ADMIN_SECRET is not a valid S... secret key');
    const admin = Keypair.fromSecret(adminSecret);
    if (current !== admin.publicKey()) throw new Error(`Adapter admin is ${String(current)}, neither ADMIN_SECRET's key nor the multisig`);
    const adapter = new Contract(adapterId);
    const proposed = await soroban.submit(admin, adapter.call('set_admin', addressScVal(multisig)), 'set_admin');
    log(`Adapter    set_admin(multisig) proposed (tx ${proposed.hash})`);
    const accepted = await soroban.submitAs(multisig, signerKeys.slice(0, threshold), adapter.call('accept_admin'), 'accept_admin');
    log(`           accept_admin signed by ${threshold} of ${signerKeys.length} keys (tx ${accepted.hash})`);
  }

  // --- 5. Read back ------------------------------------------------------------------
  const admin = await soroban.view(adapterId, 'admin');
  const pending = await soroban.view(adapterId, 'pending_admin');
  log(`\nadapter.admin()         ${String(admin)}`);
  log(`adapter.pending_admin() ${JSON.stringify(pending)}`);
  if (admin !== multisig || pending !== null) throw new Error('Admin transfer did not complete');
  log(`\nhttps://stellar.expert/explorer/testnet/account/${multisig}`);
}

main().catch((e: unknown) => {
  process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
  process.exitCode = 1;
});
