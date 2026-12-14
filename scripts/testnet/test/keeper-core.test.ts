import { describe, expect, it } from 'vitest';
import { DEFAULT_KEEPER_THRESHOLDS, capPrice, aboveHardBand, formatDecision, guardExtendDue, planPokes, storable, type KeeperAssetInput } from '../src/keeper-core.ts';
import { FIXED, GUARDED, NOW, RWA, USDC, p } from './status-fixtures.ts';

const asset = (o: Partial<KeeperAssetInput> = {}): KeeperAssetInput => ({
  asset: RWA,
  label: 'AEGRWA',
  config: GUARDED,
  sourcePrice: { price: p(1.08), timestamp: NOW - 60 },
  lastGood: null,
  ...o,
});
const one = (o: Partial<KeeperAssetInput> = {}, now = NOW) => planPokes([asset(o)], now)[0]!;

describe('aboveHardBand / storable (mirror the contract)', () => {
  it('uses the hard band edge like band_of: at the edge is not above', () => {
    // ref 1.08, hard band 20%: edge 1.296.
    expect(aboveHardBand(GUARDED, p(1.296))).toBe(false);
    expect(aboveHardBand(GUARDED, p(1.296) + 1n)).toBe(true);
  });

  it('stores only a fresh, positive, not-future, not-above-band source price', () => {
    expect(storable(GUARDED, { price: p(1.08), timestamp: NOW - 900 }, NOW).ok).toBe(true);
    expect(storable(GUARDED, { price: p(0.5), timestamp: NOW }, NOW).ok).toBe(true); // below the band is stored (D14, D15)
    expect(storable(GUARDED, { price: p(1.08), timestamp: NOW - 901 }, NOW).why).toMatch(/901 s old/);
    expect(storable(GUARDED, { price: p(1.08), timestamp: NOW + 1 }, NOW).why).toMatch(/future/);
    expect(storable(GUARDED, { price: 0n, timestamp: NOW }, NOW).why).toMatch(/not positive/);
    expect(storable(GUARDED, { price: p(2.16), timestamp: NOW }, NOW).why).toMatch(/above the hard band/);
    expect(storable(GUARDED, null, NOW).why).toMatch(/no price/);
  });

  it('stores at most the cap, like the contract since D16', () => {
    // In band but above the cap (cap at ref × (1 + cap_bps)): stored as the cap.
    const cap = capPrice(GUARDED);
    expect(storable(GUARDED, { price: cap + 1_000n, timestamp: NOW }, NOW).stored).toBe(cap);
    expect(storable(GUARDED, { price: p(1.0), timestamp: NOW }, NOW).stored).toBe(p(1.0));
  });
});

describe('planPokes', () => {
  it('pokes when nothing is stored yet', () => {
    expect(one()).toMatchObject({ action: 'poke', reason: 'no last good price stored yet', storedAgeSecs: null, warn: false });
  });

  it('pokes once the stored price is refreshSecs old and the source has a newer record', () => {
    const age = DEFAULT_KEEPER_THRESHOLDS.refreshSecs;
    expect(one({ lastGood: { price: p(1.07), timestamp: NOW - age } })).toMatchObject({ action: 'poke', storedAgeSecs: age });
    expect(one({ lastGood: { price: p(1.07), timestamp: NOW - age + 1 } })).toMatchObject({ action: 'skip', reason: expect.stringMatching(/refresh at 300 s/) });
  });

  it('skips when the stored price already is the latest source record', () => {
    const d = one({ sourcePrice: { price: p(1.08), timestamp: NOW - 60 }, lastGood: { price: p(1.08), timestamp: NOW - 60 } }, NOW + 3_600);
    // The source record is now 3,660 s old: past max_age, so a poke would not store anyway.
    expect(d.action).toBe('skip');
    const same = one({ sourcePrice: { price: p(1.08), timestamp: NOW - 60 }, lastGood: { price: p(1.08), timestamp: NOW - 60 } });
    expect(same).toMatchObject({ action: 'skip', reason: 'the stored price is already the latest source record' });
  });

  it('does not poke during a pump above the band, and warns when the stored price is old or missing', () => {
    const pump = { sourcePrice: { price: p(2.16), timestamp: NOW - 60 } };
    expect(one({ ...pump, lastGood: { price: p(1.08), timestamp: NOW - 1_800 } })).toMatchObject({ action: 'skip', warn: false });
    expect(one({ ...pump, lastGood: { price: p(1.08), timestamp: NOW - DEFAULT_KEEPER_THRESHOLDS.warnAgeSecs } })).toMatchObject({ action: 'skip', warn: true });
    expect(one(pump)).toMatchObject({ action: 'skip', warn: true, reason: expect.stringMatching(/above the hard band/) });
  });

  it('skips Fixed and unconfigured assets without a warning', () => {
    expect(planPokes([asset({ asset: USDC, label: 'USDC', config: FIXED }), asset({ config: null })], NOW).map((d) => [d.action, d.warn, d.reason])).toEqual([
      ['skip', false, 'Fixed mode: no source price is used (D2)'],
      ['skip', false, 'not configured in the adapter'],
    ]);
  });

  it('honours a custom refresh interval', () => {
    const d = planPokes([asset({ lastGood: { price: p(1.08), timestamp: NOW - 120 } })], NOW, { ...DEFAULT_KEEPER_THRESHOLDS, refreshSecs: 60 })[0]!;
    expect(d.action).toBe('poke');
  });

  it('formats one line per decision', () => {
    expect(formatDecision(one())).toBe('AEGRWA   poke stored none      no last good price stored yet');
    expect(formatDecision(one({ sourcePrice: { price: p(2.16), timestamp: NOW } }))).toMatch(/\[warning: the stored price will not cover a pump held past the window\]$/);
  });
});

describe('guardExtendDue (the pool guard TTL)', () => {
  const day = 17_280;
  it('extends only when fewer than 25 days are left', () => {
    expect(guardExtendDue(1_000_000 + 30 * day, 1_000_000)).toBe(false);
    expect(guardExtendDue(1_000_000 + 25 * day, 1_000_000)).toBe(false);
    expect(guardExtendDue(1_000_000 + 25 * day - 1, 1_000_000)).toBe(true);
    expect(guardExtendDue(1_000_000 + 2 * day, 1_000_000)).toBe(true);
  });
  it('extends when the TTL is unknown or already past', () => {
    expect(guardExtendDue(null, 1_000_000)).toBe(true);
    expect(guardExtendDue(999_000, 1_000_000)).toBe(true);
  });
  it('honours another threshold', () => {
    expect(guardExtendDue(1_000_000 + 10 * day, 1_000_000, 5)).toBe(false);
  });
});
