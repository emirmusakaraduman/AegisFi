import { describe, expect, it } from 'vitest';
import { planFeed } from '../src/feeder-core.ts';

const NOW = 1_800_000_000;
// adapter 14 decimals, mock 14 decimals: scale 1. ref 1.08.
const REF = 108_000_000_000_000n;

describe('planFeed', () => {
  it('writes the reference when the oracle has no record', () => {
    expect(planFeed(REF, null, 1n, 900, NOW)).toMatchObject({ action: 'write', price: REF });
  });

  it('skips while the record is under half of max age', () => {
    expect(planFeed(REF, { price: REF, timestamp: NOW - 449 }, 1n, 900, NOW).action).toBe('skip');
    expect(planFeed(REF, { price: REF, timestamp: NOW - 450 }, 1n, 900, NOW).action).toBe('write');
  });

  it('rewrites a stale record at the reference when the old price drifted far from it', () => {
    expect(planFeed(REF, { price: REF * 2n, timestamp: NOW - 171_386 }, 1n, 900, NOW)).toMatchObject({ action: 'write', price: REF });
  });

  it('keeps a price within 2% of the reference', () => {
    const near = (REF * 101n) / 100n;
    expect(planFeed(REF, { price: near, timestamp: NOW - 5_000 }, 1n, 900, NOW)).toMatchObject({ action: 'write', price: near });
  });

  it('scales the reference to the oracle decimals (NAV mock has 8, adapter 14)', () => {
    expect(planFeed(REF, null, 10n ** 6n, 43_200, NOW).price).toBe(108_000_000n);
  });

  it('refuses a reference it cannot use', () => {
    expect(planFeed(0n, null, 1n, 900, NOW).action).toBe('skip');
    expect(planFeed(5n, null, 10n ** 6n, 900, NOW).action).toBe('skip');
  });

  it('treats a future-dated record as stale, not fresh', () => {
    expect(planFeed(REF, { price: REF, timestamp: NOW + 100 }, 1n, 900, NOW).action).toBe('write');
  });
});
