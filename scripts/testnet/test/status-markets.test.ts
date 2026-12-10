import { describe, expect, it } from 'vitest';
import { marketVolume, parseMarkets } from '../src/status.ts';

const ISSUER = 'GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR';
const USDC_ISSUER = 'GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U';

describe('market volume (D12)', () => {
  it('parses AEGIS_MONITOR_MARKETS', () => {
    const m = parseMarkets(` AEGRWA=AEGRWA:${ISSUER}/USDC:${USDC_ISSUER} , XLMX=native/USDC:${USDC_ISSUER}`);
    expect(m.get('AEGRWA')).toEqual({ base: { kind: 'credit', code: 'AEGRWA', issuer: ISSUER }, counter: { kind: 'credit', code: 'USDC', issuer: USDC_ISSUER } });
    expect(m.get('XLMX')!.base).toEqual({ kind: 'native' });
    expect(parseMarkets(undefined).size).toBe(0);
    expect(() => parseMarkets('AEGRWA')).toThrow(/LABEL=CODE:ISSUER/);
    expect(() => parseMarkets('AEGRWA=BAD/USDC:x')).toThrow();
  });

  it('sums counter volume and trades over the window', () => {
    expect(marketVolume([{ trade_count: '3', counter_volume: '100.5' }, { trade_count: 2, counter_volume: '20' }], 3600)).toEqual({ volumeUsd: 120.5, trades: 5, windowSecs: 3600 });
    expect(marketVolume([], 3600)).toEqual({ volumeUsd: 0, trades: 0, windowSecs: 3600 });
    // g: the last 30 minutes, by bucket start.
    const end = 10_000_000;
    const aggs = [
      { timestamp: end - 45 * 60_000, trade_count: 1, counter_volume: '400' },
      { timestamp: end - 10 * 60_000, trade_count: 1, counter_volume: '50' },
    ];
    expect(marketVolume(aggs, 3600, end)).toEqual({ volumeUsd: 450, trades: 2, windowSecs: 3600, recentVolumeUsd: 50, recentSecs: 1800 });
  });
});

describe('NAV feed setting', () => {
  it('parses AEGIS_NAV_ORACLE and AEGIS_NAV_ASSETS', async () => {
    const { parseNavFeed } = await import('../src/status.ts');
    const id = 'CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF';
    const ustry = 'CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR';
    expect(parseNavFeed(undefined, 'x')).toBeUndefined();
    expect(parseNavFeed(id, ` AEGRWA=${ustry} `)).toEqual({ oracle: id, assets: new Map([['AEGRWA', ustry]]) });
    expect(() => parseNavFeed('nope', '')).toThrow(/AEGIS_NAV_ORACLE/);
    expect(() => parseNavFeed(id, 'AEGRWA=G123')).toThrow(/AEGIS_NAV_ASSETS/);
  });
});
