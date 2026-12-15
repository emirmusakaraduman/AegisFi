import { describe, expect, it } from 'vitest';
import { compareToNav, divergenceBps, quoteValue, summarize, type NavSample } from '../src/nav-core.ts';

const NOW = 1_796_632_200;

describe('NAV cross-check core', () => {
  it('reads a quote in its own decimals and signs the divergence', () => {
    expect(quoteValue({ price: 108_277_600n, timestamp: 0, decimals: 8 })).toBeCloseTo(1.082776, 9);
    expect(quoteValue({ price: 108_028_592_037_479n, timestamp: 0, decimals: 14 })).toBeCloseTo(1.08028592, 8);
    expect(divergenceBps(1.0, 1.08)).toBe(-741);
    expect(divergenceBps(1.08 * 1.03, 1.08)).toBe(300);
    expect(divergenceBps(1, 0)).toBeNull();
  });

  it('grades the gap; an old NAV is not judged', () => {
    const nav = { value: 1.08, timestamp: NOW - 9 * 3600 };
    expect(compareToNav({ value: 1.079, timestamp: NOW - 60 }, nav, NOW).verdict).toBe('agree');
    expect(compareToNav({ value: 1.05, timestamp: NOW - 60 }, nav, NOW)).toMatchObject({ verdict: 'warn', divergenceBps: -278, navAgeSecs: 32_400 });
    expect(compareToNav({ value: 0.81, timestamp: NOW - 60 }, nav, NOW).verdict).toBe('alert');
    expect(compareToNav({ value: 1.2, timestamp: NOW - 60 }, nav, NOW).verdict).toBe('alert');
    expect(compareToNav({ value: 0.81, timestamp: NOW - 60 }, { value: 1.08, timestamp: NOW - 3 * 86_400 }, NOW).verdict).toBe('nav_stale');
    expect(compareToNav(null, nav, NOW).verdict).toBe('no_data');
  });

  it('summarizes samples per asset: spread, alert share and NAV cadence', () => {
    const s = (at: number, div: number | null, navTs: number | null, label = 'USTRY'): NavSample => ({ at, asset: 'C', label, market: 1, marketTs: at, nav: 1, navTs, divergenceBps: div });
    const samples = [s(NOW, -20, NOW - 100), s(NOW + 300, -30, NOW - 100), s(NOW + 600, -600, NOW + 43_100), s(NOW + 900, 250, NOW + 43_100), s(NOW + 1_200, 10, NOW - 300_000), s(NOW, 5, NOW, 'CETES')];
    const [u, c] = summarize(samples);
    expect(u).toMatchObject({ label: 'USTRY', samples: 5, compared: 4, minDivergenceBps: -600, maxDivergenceBps: 250, p95AbsDivergenceBps: 600, warnShare: 0.5, alertShare: 0.25, navUpdates: 3, navMaxGapSecs: 299_900 });
    expect(c).toMatchObject({ label: 'CETES', compared: 1, navMaxGapSecs: null });
  });
});

// These tests import nav-watch (and with it the Stellar SDK) on demand; under a loaded workspace run that import alone can pass the 5 s default.
describe('nav-watch log and failure handling', { timeout: 30_000 }, () => {
  it('rotates a log past the size limit to <file>.1, replacing the older one', async () => {
    const { mkdtempSync, writeFileSync, existsSync, readFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { rotateIfLarge } = await import('../src/nav-watch.ts');
    const d = mkdtempSync(join(tmpdir(), 'nw-'));
    const f = join(d, 'log.jsonl');
    expect(rotateIfLarge(f, 10)).toBe(false);
    writeFileSync(f, 'a'.repeat(5));
    expect(rotateIfLarge(f, 10)).toBe(false);
    writeFileSync(f, 'b'.repeat(20));
    expect(rotateIfLarge(f, 10)).toBe(true);
    expect(existsSync(f)).toBe(false);
    writeFileSync(f, 'c'.repeat(30));
    expect(rotateIfLarge(f, 10)).toBe(true);
    expect(readFileSync(`${f}.1`, 'utf8')).toBe('c'.repeat(30));
  });
  it('trips after N failed reads in a row and resets on a good read', async () => {
    const { FailureCounter } = await import('../src/nav-watch.ts');
    const c = new FailureCounter(3);
    c.fail();
    c.fail();
    expect(c.tripped).toBe(false);
    c.ok();
    c.fail();
    c.fail();
    expect(c.tripped).toBe(false);
    c.fail();
    expect(c.tripped).toBe(true);
    expect(c.count).toBe(3);
  });
});
