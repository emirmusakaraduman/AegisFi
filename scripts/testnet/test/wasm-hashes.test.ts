import { describe, expect, it } from 'vitest';
import { CONTRACTS, buildManifest, manifestKey, manifestProblems, rustChannel, textSha256 } from '../../build/wasm-hashes.ts';

const H = (c: string) => c.repeat(64);
const wasm = { aegis_adapter: H('a'), pool_guard: H('b'), mock_oracle: H('c') };
const deployed = { aegisAdapter: { wasmSha256: H('a') }, poolGuard: { wasmSha256: H('b') }, mockSourceOracle: { wasmSha256: H('c') } };
const manifest = buildManifest(wasm, '1.100.1', 'lock\n');

describe('wasm hash manifest', () => {
  it('hashes text the same with LF and CRLF line endings', () => {
    expect(textSha256('a\r\nb\r\n')).toBe(textSha256('a\nb\n'));
    expect(textSha256('a\nb\n')).not.toBe(textSha256('a\nc\n'));
  });

  it('reads the channel of rust-toolchain.toml', () => {
    expect(rustChannel('[toolchain]\nchannel = "1.100.1"\ntargets = ["wasm32v1-none"]\n')).toBe('1.100.1');
    expect(() => rustChannel('[toolchain]\n')).toThrow();
  });

  it('covers the three contracts, each tied to the deployment record', () => {
    expect(CONTRACTS.map((c) => c.wasm)).toEqual(['aegis_adapter', 'pool_guard', 'mock_oracle']);
    expect(Object.keys(deployed).sort()).toEqual(CONTRACTS.map((c) => c.deployment).sort());
  });

  it('has no problem when the build, the manifest and the deployment agree', () => {
    expect(manifestProblems(manifest, manifest, deployed)).toEqual([]);
  });

  it('names a wasm that was built differently', () => {
    const problems = manifestProblems(buildManifest({ ...wasm, pool_guard: H('d') }, '1.100.1', 'lock\n'), manifest, deployed);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('pool_guard.wasm');
  });

  it('names a changed Cargo.lock and a changed toolchain', () => {
    const problems = manifestProblems(buildManifest(wasm, '1.101.0', 'other lock\n'), manifest, deployed);
    expect(problems.some((p) => p.includes('Rust channel'))).toBe(true);
    expect(problems.some((p) => p.includes('Cargo.lock'))).toBe(true);
  });

  it('checks a Linux build against its own record and keeps the deployment tied to the other', () => {
    const linux = { ...wasm, aegis_adapter: H('f'), mock_oracle: H('g') };
    const both = { ...manifest, wasmLinux: linux };
    // A Linux build equals the Linux record, not the deployed bytes, and that is fine.
    expect(manifestProblems(buildManifest(linux, '1.100.1', 'lock\n'), both, deployed, 'wasmLinux')).toEqual([]);
    // The same build on Windows would be a mismatch.
    expect(manifestProblems(buildManifest(linux, '1.100.1', 'lock\n'), both, deployed, 'wasm').length).toBe(2);
    // The deployment record is checked against `wasm` whichever platform runs.
    const stale = manifestProblems(buildManifest(linux, '1.100.1', 'lock\n'), both, { ...deployed, aegisAdapter: { wasmSha256: H('e') } }, 'wasmLinux');
    expect(stale).toHaveLength(1);
    expect(stale[0]).toContain('deployment.json');
  });

  it('says so when this platform has no record yet', () => {
    const problems = manifestProblems(manifest, manifest, deployed, 'wasmLinux');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('wasmLinux');
  });

  it('picks the record by platform', () => {
    expect(manifestKey('linux')).toBe('wasmLinux');
    expect(manifestKey('win32')).toBe('wasm');
  });

  it('names a manifest that no longer matches what is deployed', () => {
    const problems = manifestProblems(manifest, manifest, { ...deployed, aegisAdapter: { wasmSha256: H('e') } });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('deployment.json');
  });
});
