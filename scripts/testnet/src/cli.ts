/**
 * Shared helpers for the testnet CLIs: finding and loading `.env` with a clear
 * message, and the one place that reads, generates (never prints) and funds a
 * testnet key. deploy-oracles, setup-pool and keeper used to carry their own copies.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { EnvFile, missingEnvMessage } from './env-file.ts';
import { fundWithFriendbot, type RetryOptions } from './retry.ts';
import type { Soroban } from './soroban.ts';

/** Repository root (this file lives in scripts/testnet/src). */
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/**
 * The repo's `.env`. A clean checkout has none: say what to do instead of a raw
 * ENOENT. Scripts that create `.env` themselves (deploy-oracles) call
 * `new EnvFile(...).ensureFrom(...)` first.
 */
export function loadEnv(root: string = REPO_ROOT): EnvFile {
  const env = new EnvFile(join(root, '.env'));
  if (!env.exists()) throw new Error(missingEnvMessage(env.path));
  return env;
}

/**
 * A secret key from `.env` (or, with `preferProcessEnv`, the process
 * environment first: CI, a service manager). An empty value generates a fresh
 * testnet key and saves it to `.env`; the secret is never printed.
 */
export function ensureKey(env: EnvFile, name: string, opts: { preferProcessEnv?: boolean } = {}): { key: Keypair; created: boolean } {
  const fromProcess = opts.preferProcessEnv ? (process.env[name] ?? '') : '';
  const secret = fromProcess || (env.read()[name] ?? '');
  if (StrKey.isValidEd25519SecretSeed(secret)) return { key: Keypair.fromSecret(secret), created: false };
  if (secret !== '') throw new Error(`${name} is not a valid S... secret key`);
  const key = Keypair.random();
  env.set({ [name]: key.secret() });
  return { key, created: true };
}

/** Fund `account` (G...) with friendbot unless it exists. Returns true if it was funded now. */
export async function ensureFunded(soroban: Soroban, friendbotUrl: string, account: string, retry: RetryOptions = {}): Promise<boolean> {
  try {
    await soroban.server.getAccount(account);
    return false;
  } catch {
    await fundWithFriendbot(friendbotUrl, account, retry);
    return true;
  }
}
