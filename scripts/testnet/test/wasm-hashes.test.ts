import { describe, expect, it } from 'vitest';
import { CONTRACTS, buildManifest, manifestProblems, rustChannel, textSha256 } from '../../build/wasm-hashes.ts';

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

  it('names a manifest that no longer matches what is deployed', () => {
    const problems = manifestProblems(manifest, manifest, { ...deployed, aegisAdapter: { wasmSha256: H('e') } });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('deployment.json');
  });
});

describe('wasm hash manifest: strictness', () => {
  it('fails when the deployment record has no wasmSha256 for a contract', () => {
    const problems = manifestProblems(manifest, manifest, { aegisAdapter: { wasmSha256: H('a') }, poolGuard: {}, mockSourceOracle: { wasmSha256: H('c') } });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('pool_guard.wasm');
    expect(problems[0]).toContain('no wasmSha256');
  });

  it('fails when the installed stellar-cli is not the one in the manifest', async () => {
    expect(manifestProblems(manifest, manifest, deployed, '30.0.1')).toEqual([]);
    const problems = manifestProblems(manifest, manifest, deployed, '31.0.0');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('stellar-cli: 31.0.0 is installed');
    const { parseStellarVersion } = await import('../../build/wasm-hashes.ts');
    expect(parseStellarVersion('stellar 30.0.1 (abcdef)\nstellar-xdr 30.0.0\n')).toBe('30.0.1');
    expect(parseStellarVersion('nope')).toBeNull();
  });
});

describe('wasm size budget', () => {
  it('passes within the growth limit and names a wasm that grew past it or is missing', async () => {
    const { sizeProblems } = await import('../../build/wasm-size.ts');
    const budget = { maxGrowthPercent: 20, baselineBytes: { aegis_adapter: 1000, pool_guard: 500, mock_oracle: 100 } };
    expect(sizeProblems({ aegis_adapter: 1200, pool_guard: 400, mock_oracle: 100 }, budget)).toEqual([]);
    const over = sizeProblems({ aegis_adapter: 1201, pool_guard: 500, mock_oracle: null }, budget);
    expect(over).toHaveLength(2);
    expect(over[0]).toContain('aegis_adapter.wasm is 1201 bytes');
    expect(over[1]).toContain('mock_oracle.wasm is missing');
    expect(sizeProblems({ aegis_adapter: 1, pool_guard: 1, mock_oracle: 1 }, { maxGrowthPercent: 20, baselineBytes: {} })).toHaveLength(3);
  });
});
