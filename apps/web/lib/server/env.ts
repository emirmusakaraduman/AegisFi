/**
 * Server-only settings. Reads the repository's root `.env` (the same file the
 * testnet scripts use); secrets in it never leave the server.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseEnv } from 'node:util';

/** The monorepo root: the nearest folder up from the working directory with pnpm-workspace.yaml. */
export function repoRoot(start: string = process.cwd()): string {
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const up = dirname(dir);
    if (up === dir) throw new Error(`No pnpm-workspace.yaml above ${start}`);
    dir = up;
  }
}

let cached: Record<string, string> | null = null;

/**
 * The only secrets the web server may hold: the testnet services' keys, the
 * dev signer and FEEDER_SECRET (the on-demand feed: a key that is only the admin of
 * the testnet mock oracles, safe on a live server). On a live server only FEEDER_SECRET
 * is set; the services and the dev signer are off in production builds. The multisig signers, guardian, keeper and test-actor keys in
 * the same `.env` are never loaded, so a compromised web process cannot reach
 * the 2-of-3 admin.
 */
export const WEB_SECRETS: readonly string[] = ['ADMIN_SECRET', 'WHALE_SECRET', 'RWA_ISSUER_SECRET', 'WEB_DEV_SIGNER_SECRET', 'FEEDER_SECRET'];

/** A key that holds a secret (by the project's naming): `*_SECRET`, `*_SECRETS`, `*_SEED`. */
export const isSecretKey = (k: string): boolean => /_(SECRETS?|SEED)$/.test(k);

/** Keep non-secret keys and the allowed secrets. */
export function webOnly(vars: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) if (v !== undefined && (!isSecretKey(k) || WEB_SECRETS.includes(k))) out[k] = v;
  return out;
}

/**
 * Root `.env` values the web server may use; the process environment wins for
 * every key the file has or the app reads (`AEGIS_WEB_*`, network URLs, the
 * allowed secrets). Other secrets are dropped from both.
 */
export function env(): Record<string, string> {
  if (!cached) {
    const path = join(repoRoot(), '.env');
    const file = existsSync(path) ? webOnly(parseEnv(readFileSync(path, 'utf8')) as Record<string, string>) : {};
    const fromProcess = webOnly(process.env);
    const merged: Record<string, string> = { ...file };
    for (const [k, v] of Object.entries(fromProcess)) {
      if (k in file || k.startsWith('AEGIS_') || WEB_SECRETS.includes(k) || /^(STELLAR_NETWORK|NETWORK_PASSPHRASE|(HORIZON|RPC|FRIENDBOT)_URL(_MAINNET)?)$/.test(k)) merged[k] = v;
    }
    cached = merged;
  }
  return cached;
}

/** For tests. */
export function resetEnvCache(): void {
  cached = null;
}

/**
 * The testnet helper services (BLND:USDC LP for the backstop, the issuer's
 * authorization of the pool) sign with the project's own testnet keys. They
 * exist for the local demo only: opt-in flag, testnet, local requests.
 */
export function servicesEnabled(): boolean {
  return process.env['NODE_ENV'] !== 'production' && env()['AEGIS_WEB_TESTNET_SERVICES'] === '1' && env()['STELLAR_NETWORK'] === 'testnet';
}

/** A server-side test signer for exercising the flow without a browser wallet: development only. */
export function devSignerEnabled(): boolean {
  return (
    process.env['NODE_ENV'] !== 'production' &&
    env()['AEGIS_WEB_DEV_SIGNER'] === '1' &&
    env()['STELLAR_NETWORK'] === 'testnet' &&
    /^S[A-Z2-7]{55}$/.test(env()['WEB_DEV_SIGNER_SECRET'] ?? '')
  );
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const LOOPBACK_ADDRESS = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i;

/**
 * True if the request came to a loopback host name and from a loopback
 * address. Next fills `x-forwarded-for` with the socket's remote address when
 * no proxy did (base-server.js `??=`), and a reverse proxy appends the
 * client's, so any non-loopback hop refuses. A client that reaches a server
 * bound to 0.0.0.0 can forge both headers: the server must listen on
 * 127.0.0.1 (the dev and start scripts do), and the services and dev signer
 * are off in production builds.
 */
export function isLocalRequest(req: Request): boolean {
  try {
    const url = new URL(req.url);
    const host = (req.headers.get('host') ?? url.host).replace(/:\d+$/, '');
    if (!LOCAL_HOSTS.has(url.hostname) || !LOCAL_HOSTS.has(host)) return false;
    if (req.headers.get('forwarded') !== null || req.headers.get('x-real-ip') !== null) return false;
    const hops = (req.headers.get('x-forwarded-for') ?? '').split(',').map((h) => h.trim()).filter(Boolean);
    return hops.every((h) => LOOPBACK_ADDRESS.test(h));
  } catch {
    return false;
  }
}
