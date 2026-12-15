import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BLEND_MAX_PRICE_AGE_SECS as ANALYZER_MAX_AGE } from '../../analyzer/src/checks.ts';
import { ADAPTER_MAX_REF_STEP_BPS, ADAPTER_MIN_REF_INTERVAL_SECS, ADAPTER_WINDOW_RECORDS, BLEND_MAX_PRICE_AGE_SECS as ENGINE_MAX_AGE } from '../../risk-engine/src/config.ts';
import { BLEND_MAX_PRICE_AGE_SECS, BPS, CONFIG_DELAY_SECS, CONFIRM_DEN, CONFIRM_NUM, MAX_REF_STEP_BPS, MAX_WINDOW_RECORDS, MIN_REF_INTERVAL_SECS, refMove, type AssetConfig } from '../src/adapter.ts';

// The constants are copied by hand into three TypeScript packages and the contract.
// This pins every copy to the contract's source text, so a change in one place fails here.
const rust = readFileSync(new URL('../../../contracts/aegis-adapter/src/lib.rs', import.meta.url), 'utf8');

/** Value of `pub const NAME: type = expr;`, expr being digits, `_`, `*` only. */
function rustConst(name: string): bigint {
  const m = new RegExp(`pub const ${name}: [a-z0-9]+ = ([0-9_ *]+);`).exec(rust);
  if (!m) throw new Error(`pub const ${name} not found in contracts/aegis-adapter/src/lib.rs`);
  return m[1]!.split('*').reduce((acc, f) => acc * BigInt(f.replaceAll('_', '').trim()), 1n);
}

describe('constants: the Rust adapter and the TypeScript copies agree', () => {
  it('simulator copies equal the contract', () => {
    expect(BPS).toBe(rustConst('BPS'));
    expect(BLEND_MAX_PRICE_AGE_SECS).toBe(rustConst('BLEND_MAX_PRICE_AGE_SECS'));
    expect(CONFIG_DELAY_SECS).toBe(rustConst('CONFIG_DELAY_SECS'));
    expect(MIN_REF_INTERVAL_SECS).toBe(rustConst('MIN_REF_INTERVAL_SECS'));
    expect(BigInt(MAX_REF_STEP_BPS)).toBe(rustConst('MAX_REF_STEP_BPS'));
    expect(BigInt(MAX_WINDOW_RECORDS)).toBe(rustConst('MAX_WINDOW_RECORDS'));
    expect(CONFIRM_NUM).toBe(rustConst('CONFIRM_NUM'));
    expect(CONFIRM_DEN).toBe(rustConst('CONFIRM_DEN'));
  });

  it('risk-engine and analyzer copies equal the contract and the simulator', () => {
    expect(BigInt(ENGINE_MAX_AGE)).toBe(rustConst('BLEND_MAX_PRICE_AGE_SECS'));
    expect(BigInt(ANALYZER_MAX_AGE)).toBe(rustConst('BLEND_MAX_PRICE_AGE_SECS'));
    expect(BigInt(ADAPTER_MAX_REF_STEP_BPS)).toBe(BigInt(MAX_REF_STEP_BPS));
    expect(BigInt(ADAPTER_MIN_REF_INTERVAL_SECS)).toBe(MIN_REF_INTERVAL_SECS);
    expect(BigInt(ADAPTER_WINDOW_RECORDS)).toBe(BigInt(MAX_WINDOW_RECORDS));
  });
});

// refMove / withinStep are not in the Rust-written vector file (the generator would need a Rust
// change); these are hand-computed from `|new − old| × 10,000 ≤ old × step_bps` and ref_covers_source.
describe('refMove: hand-computed cases', () => {
  const ONE = 10n ** 14n;
  const cfg: AssetConfig = { mode: 'Guarded', refPrice: ONE, capBps: 200, hardBandBps: 1_500, lowBandBps: 1_000, windowSecs: 3_600n, maxAgeSecs: 900n, maxRefStepBps: 500, minRefIntervalSecs: 3_600n };

  it('allows a step of exactly max_ref_step_bps and refuses one unit more (either direction)', () => {
    expect(refMove(cfg, ONE * 105n / 100n, null)).toBe('ok');
    expect(refMove(cfg, ONE * 105n / 100n + 1n, null)).toBe('RefStepTooLarge');
    expect(refMove(cfg, ONE * 95n / 100n, null)).toBe('ok');
    expect(refMove(cfg, ONE * 95n / 100n - 1n, null)).toBe('RefStepTooLarge');
    expect(refMove(cfg, ONE, null)).toBe('ok');
  });

  it('a fall is free only while the new cap still covers the fresh source price', () => {
    // New ref 0.90 → cap 0.918. Source 0.91 is covered, 0.92 is not.
    expect(refMove(cfg, ONE * 90n / 100n, ONE * 91n / 100n)).toBe('ok');
    expect(refMove(cfg, ONE * 90n / 100n, ONE * 92n / 100n)).toBe('RefBelowSource');
    // Exactly at the cap: 0.918 is covered.
    expect(refMove(cfg, ONE * 90n / 100n, ONE * 918n / 1000n)).toBe('ok');
  });

  it('a fixed asset never moves, and an invalid ref is refused', () => {
    expect(refMove({ ...cfg, mode: 'Fixed', capBps: 0, hardBandBps: 0, lowBandBps: 0, windowSecs: 0n, maxAgeSecs: 0n }, ONE, null)).toBe('FixedRefLocked');
    expect(refMove(cfg, 0n, null)).toBe('InvalidConfig');
  });
});
