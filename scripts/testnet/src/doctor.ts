#!/usr/bin/env node
/**
 * Preflight for a checkout: one command that says what is missing before a
 * script fails halfway. Read only: it sends no transaction, creates no key and
 * never prints a secret (a key is reported as "set" or "malformed").
 *
 *   pnpm run doctor [--offline] [--min-xlm 10]
 *
 * (`pnpm doctor` without `run` is pnpm's own command.)
 *
 * Checks: .env and its keys, node / pnpm / rust / stellar-cli against the pins,
 * the release wasm against artifacts/wasm-hashes.json, the RPC, and the XLM
 * balance of each configured testnet account. Exit codes: 0 no failure
 * (warnings allowed), 1 at least one failure, 2 bad arguments.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { CONTRACTS, parseStellarVersion, rustChannel, sha256, type Manifest } from '../../build/wasm-hashes.ts';
import { REPO_ROOT } from './cli.ts';
import { EnvFile } from './env-file.ts';
import { errorText, withRetry } from './retry.ts';
import { Soroban, testnetSettings } from './soroban.ts';

export type Level = 'ok' | 'warn' | 'fail';
export interface Check {
  level: Level;
  name: string;
  detail: string;
}
const ok = (name: string, detail: string): Check => ({ level: 'ok', name, detail });
const warn = (name: string, detail: string): Check => ({ level: 'warn', name, detail });
const fail = (name: string, detail: string): Check => ({ level: 'fail', name, detail });

/** Secret keys the testnet scripts use, and whether an empty value is fine (a script generates it). */
export const SECRET_KEYS: { name: string; generated: boolean }[] = [
  { name: 'ADMIN_SECRET', generated: true },
  { name: 'GUARDIAN_SECRET', generated: true },
  { name: 'KEEPER_SECRET', generated: true },
  { name: 'RWA_ISSUER_SECRET', generated: true },
  { name: 'BORROWER_SECRET', generated: true },
  { name: 'LIQUIDATOR_SECRET', generated: true },
  { name: 'WHALE_SECRET', generated: true },
];

/** Numeric parts of "1.2.3" (anything after is ignored). */
export function versionParts(v: string): number[] {
  return (/^v?(\d+(?:\.\d+)*)/.exec(v.trim())?.[1] ?? '').split('.').filter(Boolean).map(Number);
}

/** -1, 0 or 1; a missing part counts as 0. */
export function compareVersions(a: string, b: string): number {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** The pinned versions of this repo: package.json (engines.node, packageManager), rust-toolchain.toml and the manifest. */
export function pinsFrom(pkg: { engines?: { node?: string }; packageManager?: string }, toolchainToml: string, manifest: { build: { stellarCli: string } }) {
  return {
    nodeMin: /(\d+(?:\.\d+)*)/.exec(pkg.engines?.node ?? '')?.[1] ?? '0',
    pnpm: /^pnpm@(\d+\.\d+\.\d+)/.exec(pkg.packageManager ?? '')?.[1] ?? null,
    rust: rustChannel(toolchainToml),
    stellarCli: manifest.build.stellarCli,
  };
}

/** `.env` checks that need no network. `vars` is the parsed file; secrets are only classified. */
export function envChecks(vars: Record<string, string | undefined>): Check[] {
  const out: Check[] = [];
  for (const k of ['RPC_URL', 'FRIENDBOT_URL', 'NETWORK_PASSPHRASE']) out.push(vars[k] ? ok(k, 'set') : fail(k, 'missing (copy it from .env.example)'));
  if (vars['STELLAR_NETWORK'] !== 'testnet') out.push(fail('STELLAR_NETWORK', `must be "testnet" (testnet only), got "${vars['STELLAR_NETWORK'] ?? ''}"`));
  if (vars['NETWORK_PASSPHRASE'] && vars['NETWORK_PASSPHRASE'] !== Networks.TESTNET) out.push(fail('NETWORK_PASSPHRASE', 'is not the testnet passphrase'));
  for (const { name, generated } of SECRET_KEYS) {
    const v = vars[name] ?? '';
    const external = name === 'KEEPER_SECRET' && !!vars['KEEPER_SIGNER_COMMAND'] && !!vars['KEEPER_PUBLIC_KEY'];
    if (v === '') out.push(external ? ok(name, 'external signer configured') : generated ? warn(name, 'empty: the script that needs it generates and saves one') : fail(name, 'empty'));
    else if (StrKey.isValidEd25519SecretSeed(v)) out.push(ok(name, 'set (valid S... key)'));
    else out.push(fail(name, 'set but not a valid S... secret key'));
  }
  return out;
}

export function versionCheck(name: string, found: string | null, pin: string, mode: 'exact' | 'min'): Check {
  if (found === null) return fail(name, `not found (needs ${mode === 'min' ? '>= ' : ''}${pin})`);
  const c = compareVersions(found, pin);
  if (mode === 'min' ? c >= 0 : c === 0) return ok(name, `${found} (pin ${mode === 'min' ? '>= ' : ''}${pin})`);
  return fail(name, `${found} installed, ${mode === 'min' ? 'needs >= ' : 'pinned to '}${pin}`);
}

export function balanceCheck(label: string, xlm: number | null, minXlm: number): Check {
  if (xlm === null) return warn(`balance ${label}`, 'account does not exist yet (friendbot funds it when its script first runs)');
  return xlm >= minXlm ? ok(`balance ${label}`, `${xlm.toFixed(2)} XLM`) : fail(`balance ${label}`, `${xlm.toFixed(2)} XLM is below the minimum ${minXlm} XLM: fund it with friendbot`);
}

/** Wasm files against the manifest: missing and different are failures. */
export function wasmChecks(built: Record<string, string | null>, manifest: Manifest): Check[] {
  return CONTRACTS.map((c) => {
    const have = built[c.wasm];
    const want = manifest.wasm[c.wasm];
    if (have === null || have === undefined) return fail(`wasm ${c.wasm}`, 'not built: run `pnpm build:contracts`');
    return have === want ? ok(`wasm ${c.wasm}`, `${have.slice(0, 12)}… matches the manifest`) : fail(`wasm ${c.wasm}`, `built ${have.slice(0, 12)}…, manifest ${String(want).slice(0, 12)}… (rebuild with the pinned toolchain, or update the manifest deliberately)`);
  });
}

function toolVersion(cmd: string, args: string[]): string | null {
  const r = spawnSync(cmd, args, { encoding: 'utf8', shell: process.platform === 'win32' });
  return r.status === 0 ? r.stdout : null;
}

async function xlmBalance(horizon: string, account: string): Promise<number | null> {
  const res = await withRetry(async () => {
    const r = await fetch(`${horizon.replace(/\/+$/, '')}/accounts/${account}`, { signal: AbortSignal.timeout(15_000) });
    if (r.status === 404) return null;
    if (!r.ok) throw Object.assign(new Error(`Horizon HTTP ${r.status}`), { status: r.status });
    return (await r.json()) as { balances?: { asset_type: string; balance: string }[] };
  });
  if (res === null) return null;
  return Number(res.balances?.find((b) => b.asset_type === 'native')?.balance ?? 0);
}

export async function runDoctor(opts: { root: string; offline: boolean; minXlm: number }): Promise<Check[]> {
  const { root } = opts;
  const out: Check[] = [];

  // .env
  const env = new EnvFile(join(root, '.env'));
  let vars: Record<string, string | undefined> = {};
  if (!env.exists()) out.push(fail('.env', 'not found: run `cp .env.example .env`'));
  else {
    out.push(ok('.env', 'present'));
    vars = { ...env.read(), ...process.env };
    out.push(...envChecks(vars));
  }

  // Versions against the pins
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { engines?: { node?: string }; packageManager?: string };
  const manifest = JSON.parse(readFileSync(join(root, 'artifacts', 'wasm-hashes.json'), 'utf8')) as Manifest;
  const pins = pinsFrom(pkg, readFileSync(join(root, 'rust-toolchain.toml'), 'utf8'), manifest);
  out.push(versionCheck('node', process.versions.node, pins.nodeMin, 'min'));
  const pnpmOut = toolVersion('pnpm', ['--version']) ?? toolVersion('corepack', ['pnpm', '--version']);
  if (pins.pnpm) out.push(versionCheck('pnpm', pnpmOut?.trim() ?? null, pins.pnpm, 'exact'));
  const rustc = toolVersion('rustc', ['--version']);
  out.push(versionCheck('rust', rustc ? (/rustc (\S+)/.exec(rustc)?.[1] ?? null) : null, pins.rust, 'exact'));
  const stellar = toolVersion('stellar', ['--version']);
  out.push(versionCheck('stellar-cli', stellar ? parseStellarVersion(stellar) : null, pins.stellarCli, 'exact'));

  // Wasm
  const dir = join(root, 'target', 'wasm32v1-none', 'release');
  const built: Record<string, string | null> = {};
  for (const c of CONTRACTS) {
    const f = join(dir, `${c.wasm}.wasm`);
    built[c.wasm] = existsSync(f) ? sha256(readFileSync(f)) : null;
  }
  out.push(...wasmChecks(built, manifest));

  // Network and balances (read only)
  if (opts.offline) {
    out.push(warn('network', 'skipped (--offline)'));
    return out;
  }
  try {
    const settings = testnetSettings(vars);
    const soroban = new Soroban(settings);
    const net = await withRetry(() => soroban.server.getNetwork());
    out.push(net.passphrase === Networks.TESTNET ? ok('rpc', `${settings.rpcUrl} is testnet (protocol ${net.protocolVersion})`) : fail('rpc', `${settings.rpcUrl} serves "${net.passphrase}", not testnet`));
    const horizon = vars['HORIZON_URL'];
    if (!horizon) out.push(warn('balances', 'HORIZON_URL not set: skipped'));
    else {
      const accounts: [string, string | null][] = SECRET_KEYS.map(({ name }) => {
        const s = vars[name] ?? '';
        return [name.replace(/_SECRET$/, '').toLowerCase(), StrKey.isValidEd25519SecretSeed(s) ? Keypair.fromSecret(s).publicKey() : name === 'KEEPER_SECRET' ? (vars['KEEPER_PUBLIC_KEY'] ?? null) : null];
      });
      for (const [label, pub] of accounts) {
        if (!pub) continue;
        try {
          out.push(balanceCheck(label, await xlmBalance(horizon, pub), opts.minXlm));
        } catch (e) {
          out.push(warn(`balance ${label}`, `could not be read: ${errorText(e, 120)}`));
        }
      }
    }
  } catch (e) {
    out.push(fail('rpc', errorText(e)));
  }
  return out;
}

export function render(checks: Check[]): string {
  const mark = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' } as const;
  return checks.map((c) => `${mark[c.level]}  ${c.name.padEnd(22)} ${c.detail}`).join('\n');
}

async function main(): Promise<number> {
  let values: { offline?: boolean; 'min-xlm'?: string };
  try {
    ({ values } = parseArgs({ options: { offline: { type: 'boolean' }, 'min-xlm': { type: 'string', default: '10' } }, strict: true }));
  } catch (e) {
    process.stderr.write(`${errorText(e)}\nUsage: pnpm run doctor [--offline] [--min-xlm 10]\n`);
    return 2;
  }
  const minXlm = Number(values['min-xlm']);
  if (!Number.isFinite(minXlm) || minXlm < 0) {
    process.stderr.write('--min-xlm must be a number >= 0\n');
    return 2;
  }
  const checks = await runDoctor({ root: REPO_ROOT, offline: !!values.offline, minXlm });
  process.stdout.write(`${render(checks)}\n`);
  const fails = checks.filter((c) => c.level === 'fail').length;
  const warns = checks.filter((c) => c.level === 'warn').length;
  process.stdout.write(`\n${fails === 0 ? 'Ready' : `${fails} problem${fails === 1 ? '' : 's'} to fix`}${warns ? `, ${warns} warning${warns === 1 ? '' : 's'}` : ''}.\n`);
  return fails === 0 ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`doctor: ${errorText(e)}\n`);
      process.exit(2);
    },
  );
}
