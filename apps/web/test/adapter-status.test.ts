import { describe, expect, it } from 'vitest';
import { assetStatus, classifyAge, stellarAssets, worstState } from '../lib/server/adapter-status.ts';

const D = 7;
const cfg = { mode: ['Guarded'], ref_price: 10_500_000n, cap_bps: 200, max_age_secs: 3_600 };
const price = (usd: number, ts: number) => ({ price: BigInt(Math.round(usd * 10 ** D)), timestamp: ts });

describe('adapter status', () => {
  it('calls a price fresh, aging or stale against the source max age', () => {
    expect(classifyAge(600, 3_600)).toBe('fresh');
    expect(classifyAge(2_400, 3_600)).toBe('aging');
    expect(classifyAge(4_000, 3_600)).toBe('stale');
  });

  it('never allows more than the 24 h Blend limit', () => {
    expect(classifyAge(90_000, 7 * 86_400)).toBe('stale');
  });

  it('reads the ceiling as reference × (1 + cap)', () => {
    const s = assetStatus('USTRY', cfg, price(1.05, 1_000), D, 1_300);
    expect(s.ceilingUsd).toBeCloseTo(1.071, 6);
    expect(s.ageSecs).toBe(300);
    expect(s.state).toBe('fresh');
  });

  it('reports None when the adapter answers nothing', () => {
    expect(assetStatus('USTRY', cfg, null, D, 1_300).state).toBe('none');
  });

  it('keeps the source oracle write time when the adapter answers nothing (paused testnet feed)', () => {
    const s = assetStatus('USTRY', cfg, null, D, 200_000, price(1.05, 1_000));
    expect(s).toMatchObject({ state: 'none', priceUsd: null, sourceWrittenAt: 1_000 });
    expect(assetStatus('USTRY', cfg, null, D, 1_300).sourceWrittenAt).toBeNull();
  });

  it('treats a Fixed asset as always fresh', () => {
    const s = assetStatus('USDC', { mode: ['Fixed'], ref_price: 10_000_000n }, price(1, 0), D, 999_999);
    expect(s).toMatchObject({ mode: 'Fixed', state: 'fixed', ageSecs: null, ceilingUsd: null });
  });

  it('reads the adapter asset list as SEP-40 Stellar assets only', () => {
    const c = 'CBDTWAH4CFHFVJVDKD2RPCNAMSS6CGS5JZTGPJB3JA24XWHH4E4X2O3W';
    expect(stellarAssets([['Stellar', c], ['Other', 'BTC'], ['Stellar', 'not-a-contract']])).toEqual([c]);
    expect(stellarAssets(null)).toEqual([]);
  });

  it('shows the worst state', () => {
    expect(worstState(['fixed', 'fresh', 'stale'])).toBe('stale');
    expect(worstState(['fixed'])).toBe('fixed');
  });
});
