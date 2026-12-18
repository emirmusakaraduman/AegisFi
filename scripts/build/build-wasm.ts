#!/usr/bin/env node
/**
 * `stellar contract build` that gives the same wasm on every platform.
 *
 *   node scripts/build/build-wasm.ts [stellar contract build args]
 *
 * The deployed testnet contracts were built on a Windows machine whose rustc host is
 * x86_64-pc-windows-gnu. Cargo hashes the host into every crate's metadata, which changes
 * the order of the functions in the wasm. On any other host this runs the build with
 * scripts/build/rustc-pin-host.sh as RUSTC_WRAPPER, which reports that host to cargo, so the
 * wasm (and its hash in artifacts/wasm-hashes.json) is the same. See docs/operations/REPRODUCIBLE-BUILD.md.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Keep in step with the sed line in rustc-pin-host.sh. */
export const CANONICAL_HOST = 'x86_64-pc-windows-gnu';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const WRAPPER = join(ROOT, 'scripts', 'build', 'rustc-pin-host.sh');

/** The `host:` line of `rustc -vV`. */
export function hostOf(rustcVv: string): string | undefined {
  return /^host: (\S+)\s*$/m.exec(rustcVv)?.[1];
}

/** What to do about the wrapper on this host: `pin` it, `none` (already canonical) or `unsupported` (not a POSIX shell). */
export function wrapperPlan(host: string | undefined, platform: string = process.platform): 'none' | 'pin' | 'unsupported' {
  if (host === CANONICAL_HOST) return 'none';
  return platform === 'win32' ? 'unsupported' : 'pin';
}

function main(): number {
  const vv = spawnSync('rustc', ['-vV'], { encoding: 'utf8' });
  if (vv.status !== 0) {
    process.stderr.write('rustc is not available\n');
    return 1;
  }
  const host = hostOf(vv.stdout);
  const plan = wrapperPlan(host);
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (plan === 'pin') {
    if (env.RUSTC_WRAPPER) env.AEGIS_INNER_WRAPPER = env.RUSTC_WRAPPER;
    chmodSync(WRAPPER, 0o755);
    env.RUSTC_WRAPPER = WRAPPER;
    process.stdout.write(`rustc host is ${host}: building with the host pinned to ${CANONICAL_HOST} (scripts/build/rustc-pin-host.sh)\n`);
  } else if (plan === 'unsupported') {
    process.stderr.write(`warning: rustc host is ${host}, not ${CANONICAL_HOST}: the wasm will not match artifacts/wasm-hashes.json (use the gnu host, or build on Linux/macOS/WSL)\n`);
  }
  const r = spawnSync('stellar', ['contract', 'build', ...process.argv.slice(2)], { stdio: 'inherit', env });
  return r.status ?? 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main());
