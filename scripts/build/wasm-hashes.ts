#!/usr/bin/env node
/**
 * Reproducible-build manifest: the SHA-256 of each release wasm, as built by
 * `stellar contract build` with the pinned toolchain, plus what the build
 * depended on (Rust channel, stellar-cli, SHA-256 of Cargo.lock).
 *
 *   node scripts/build/wasm-hashes.ts            # print the hashes of the local build
 *   node scripts/build/wasm-hashes.ts --write    # write artifacts/wasm-hashes.json
 *   node scripts/build/wasm-hashes.ts --check    # exit 1 if the local build differs from the
 *                                                # manifest, or the manifest from artifacts/deployment.json (CI)
 *
 * The wasm carries no host path and no symbols (`strip = "symbols"`,
 * `panic = "abort"`), so the same sources, Cargo.lock and toolchain give the
 * same bytes on any machine. Anyone can check the testnet contracts against it:
 * `docs/REPRODUCIBLE-BUILD.md`.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const WASM_DIR = join(ROOT, 'target', 'wasm32v1-none', 'release');
export const MANIFEST = join(ROOT, 'artifacts', 'wasm-hashes.json');
const STELLAR_CLI = '30.0.1';

/** Release wasm file (without `.wasm`) and the key of the same contract in artifacts/deployment.json. */
export const CONTRACTS: { wasm: string; deployment: string }[] = [
  { wasm: 'aegis_adapter', deployment: 'aegisAdapter' },
  { wasm: 'pool_guard', deployment: 'poolGuard' },
  { wasm: 'mock_oracle', deployment: 'mockSourceOracle' },
];

export interface Manifest {
  schema: 'aegisfi.wasm-hashes';
  schemaVersion: '1.0.0';
  build: { rust: string; stellarCli: string; target: 'wasm32v1-none'; command: string; cargoLockSha256: string };
  wasm: Record<string, string>;
}

export const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

/** SHA-256 of a text file with line endings normalised, so a CRLF checkout hashes like an LF one. */
export const textSha256 = (text: string): string => sha256(text.replace(/\r\n/g, '\n'));

/** The `channel` of rust-toolchain.toml. */
export function rustChannel(toml: string): string {
  const m = /^\s*channel\s*=\s*"([^"]+)"/m.exec(toml);
  if (!m) throw new Error('rust-toolchain.toml has no channel');
  return m[1]!;
}

export function buildManifest(wasm: Record<string, string>, rust: string, cargoLockText: string): Manifest {
  return {
    schema: 'aegisfi.wasm-hashes',
    schemaVersion: '1.0.0',
    build: { rust, stellarCli: STELLAR_CLI, target: 'wasm32v1-none', command: 'stellar contract build', cargoLockSha256: textSha256(cargoLockText) },
    wasm,
  };
}

/** Problems between a freshly built manifest and the committed one, and the committed one and the deployment record. */
export function manifestProblems(built: Manifest, committed: Manifest, deployed: Record<string, { wasmSha256?: string }>): string[] {
  const out: string[] = [];
  if (built.build.rust !== committed.build.rust) out.push(`Rust channel: built with ${built.build.rust}, manifest says ${committed.build.rust}`);
  if (built.build.cargoLockSha256 !== committed.build.cargoLockSha256) out.push(`Cargo.lock changed since the manifest was written (${committed.build.cargoLockSha256.slice(0, 12)}… → ${built.build.cargoLockSha256.slice(0, 12)}…)`);
  for (const c of CONTRACTS) {
    const b = built.wasm[c.wasm];
    const m = committed.wasm[c.wasm];
    if (b !== m) out.push(`${c.wasm}.wasm: built ${b?.slice(0, 16) ?? 'missing'}…, manifest ${m?.slice(0, 16) ?? 'missing'}…`);
    const d = deployed[c.deployment]?.wasmSha256;
    if (m !== undefined && d !== undefined && d !== m) out.push(`${c.wasm}.wasm: manifest ${m.slice(0, 16)}… but artifacts/deployment.json (${c.deployment}) says ${d.slice(0, 16)}…`);
  }
  return out;
}

function readBuilt(): Manifest {
  const wasm: Record<string, string> = {};
  for (const c of CONTRACTS) {
    const file = join(WASM_DIR, `${c.wasm}.wasm`);
    if (!existsSync(file)) throw new Error(`${file} is missing: run \`stellar contract build\` first`);
    wasm[c.wasm] = sha256(readFileSync(file));
  }
  return buildManifest(wasm, rustChannel(readFileSync(join(ROOT, 'rust-toolchain.toml'), 'utf8')), readFileSync(join(ROOT, 'Cargo.lock'), 'utf8'));
}

function main(): number {
  const mode = process.argv[2];
  if (mode !== undefined && mode !== '--write' && mode !== '--check') {
    process.stderr.write('Usage: node scripts/build/wasm-hashes.ts [--write | --check]\n');
    return 2;
  }
  const built = readBuilt();
  if (mode === '--write') {
    writeFileSync(MANIFEST, `${JSON.stringify(built, null, 2)}\n`);
    process.stdout.write(`Wrote ${MANIFEST}\n`);
  }
  for (const [name, hash] of Object.entries(built.wasm)) process.stdout.write(`${hash}  ${name}.wasm\n`);
  if (mode !== '--check') return 0;
  const committed = JSON.parse(readFileSync(MANIFEST, 'utf8')) as Manifest;
  const deployed = (JSON.parse(readFileSync(join(ROOT, 'artifacts', 'deployment.json'), 'utf8')) as { contracts: Record<string, { wasmSha256?: string }> }).contracts;
  const problems = manifestProblems(built, committed, deployed);
  if (problems.length > 0) {
    process.stderr.write(`wasm hashes do not match artifacts/wasm-hashes.json:\n${problems.map((p) => `  - ${p}`).join('\n')}\n`);
    return 1;
  }
  process.stdout.write('wasm hashes match artifacts/wasm-hashes.json and artifacts/deployment.json\n');
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main());
