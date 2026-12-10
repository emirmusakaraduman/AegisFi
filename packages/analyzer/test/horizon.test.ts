import { describe, expect, it } from 'vitest';
import { HorizonClient, HorizonError } from '../src/horizon.ts';
import {
  HORIZON,
  HOUR_MS,
  NOW_MS,
  USDC_ISSUER,
  USTRY,
  USTRY_ISSUER,
  assetRecord,
  fakeFetch,
  issuerAccount,
  jsonResponse,
  page,
  pool,
  textResponse,
} from './fixtures.ts';

const ustry = { kind: 'credit', code: 'USTRY', issuer: USTRY_ISSUER } as const;
const usdc = { kind: 'credit', code: 'USDC', issuer: USDC_ISSUER } as const;
const xlm = { kind: 'native' } as const;

describe('HorizonClient', () => {
  it('reads an account and asks for JSON', async () => {
    const f = fakeFetch((url) => (url.pathname === `/accounts/${USTRY_ISSUER}` ? issuerAccount() : undefined));
    const account = await new HorizonClient(`${HORIZON}/`, f.fetch).getAccount(USTRY_ISSUER);
    expect(account.flags.auth_clawback_enabled).toBe(true);
    expect(f.calls[0]?.href).toBe(`${HORIZON}/accounts/${USTRY_ISSUER}`);
    expect(f.headers[0]).toEqual({ Accept: 'application/json' });
  });

  it('looks up one asset by code and issuer, or returns null', async () => {
    const record = assetRecord();
    const f = fakeFetch((url) => page(url.searchParams.get('asset_code') === 'USTRY' ? [record] : []));
    const h = new HorizonClient(HORIZON, f.fetch);
    expect((await h.getAsset('USTRY', USTRY_ISSUER))?.contract_id).toBe(record.contract_id);
    expect(await h.getAsset('NOPE', USTRY_ISSUER)).toBeNull();
    expect(Object.fromEntries(f.calls[0]!.searchParams)).toEqual({ asset_code: 'USTRY', asset_issuer: USTRY_ISSUER });
  });

  it('sends SDEX order book parameters for credit_alphanum12 vs native', async () => {
    const f = fakeFetch(() => ({ bids: [], asks: [] }));
    await new HorizonClient(HORIZON, f.fetch).getOrderBook(ustry, xlm);
    const url = f.calls[0]!;
    expect(url.pathname).toBe('/order_book');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      selling_asset_type: 'credit_alphanum12',
      selling_asset_code: 'USTRY',
      selling_asset_issuer: USTRY_ISSUER,
      buying_asset_type: 'native',
      limit: '200',
    });
  });

  it('sends trade aggregation parameters (base/counter, window, resolution)', async () => {
    const f = fakeFetch(() => page([]));
    await new HorizonClient(HORIZON, f.fetch).getTradeAggregations({
      base: ustry,
      counter: usdc,
      startTimeMs: NOW_MS - 168 * HOUR_MS,
      endTimeMs: NOW_MS,
      resolutionMs: HOUR_MS,
    });
    expect(Object.fromEntries(f.calls[0]!.searchParams)).toEqual({
      base_asset_type: 'credit_alphanum12',
      base_asset_code: 'USTRY',
      base_asset_issuer: USTRY_ISSUER,
      counter_asset_type: 'credit_alphanum4',
      counter_asset_code: 'USDC',
      counter_asset_issuer: USDC_ISSUER,
      start_time: String(NOW_MS - 168 * HOUR_MS),
      end_time: String(NOW_MS),
      resolution: '3600000',
      limit: '200',
      order: 'asc',
    });
  });

  it('follows `next` links while pages are full, up to maxPages', async () => {
    const full = Array.from({ length: 200 }, (_, i) => pool(i + 1, [[USTRY, '1'], ['native', '1']]));
    const f = fakeFetch((url) => {
      const cursor = url.searchParams.get('cursor');
      if (cursor === null) return page(full, `${HORIZON}/liquidity_pools?reserves=${USTRY}&limit=200&cursor=p2`);
      if (cursor === 'p2') return page(full.slice(0, 5), `${HORIZON}/liquidity_pools?cursor=p3`);
      return page([]);
    });
    const pools = await new HorizonClient(HORIZON, f.fetch).listLiquidityPools(ustry);
    expect(pools).toHaveLength(205);
    // The second page was short, so the third link is not followed.
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]!.searchParams.get('reserves')).toBe(USTRY);

    const capped = fakeFetch(() => page(full, `${HORIZON}/liquidity_pools?cursor=again`));
    expect(await new HorizonClient(HORIZON, capped.fetch).listLiquidityPools(ustry, 2)).toHaveLength(400);
    expect(capped.calls).toHaveLength(2);
  });

  it('refuses to follow a `next` link to another host', async () => {
    const full = Array.from({ length: 200 }, (_, i) => assetRecord({ asset_issuer: `G${i}` }));
    const f = fakeFetch(() => page(full, 'https://evil.example/assets?cursor=1'));
    const err = await new HorizonClient(HORIZON, f.fetch).listAssetsByCode('USTRY').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HorizonError);
    expect((err as HorizonError).status).toBe(0);
    expect(f.calls).toHaveLength(1);
  });

  it('turns a Horizon problem document into HorizonError with title and detail', async () => {
    const f = fakeFetch(() => undefined);
    const err = await new HorizonClient(HORIZON, f.fetch).getAccount(USTRY_ISSUER).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HorizonError);
    expect((err as HorizonError).status).toBe(404);
    expect((err as HorizonError).url).toBe(`${HORIZON}/accounts/${USTRY_ISSUER}`);
    expect((err as Error).message).toContain('Resource Missing: The resource at the url requested was not found.');
  });

  it('keeps a non-JSON error body as text', async () => {
    const f = fakeFetch(() => textResponse(503, 'upstream timeout'));
    const err = await new HorizonClient(HORIZON, f.fetch, { sleep: async () => {} }).getOrderBook(ustry, usdc).catch((e: unknown) => e);
    expect((err as HorizonError).status).toBe(503);
    expect((err as Error).message).toContain('(upstream timeout)');
  });

  it('treats a 429 as an error, not as data', async () => {
    const f = fakeFetch(() => jsonResponse(429, { title: 'Rate Limit Exceeded', status: 429 }));
    await expect(new HorizonClient(HORIZON, f.fetch, { sleep: async () => {} }).getAsset('USTRY', USTRY_ISSUER)).rejects.toThrow(/429.*Rate Limit Exceeded/);
  });
});
