import { scValToNative, type xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { parseBackstopData, readBlendPool, reserveTotals, verifiedSacName, type ContractViewer } from '../src/blend.ts';
import { SimulationError } from '../src/soroban.ts';

const POOL = 'CCCCIQSDILITHMM7PBSLVDT5MISSY7R26MNZXCX4H7J5JQ5FPIYOGYFS';
const ORACLE = 'CD74A3C54EKUVEGUC6WNTUPOTHB624WFKXN3IYTFJGX3EHXDXHCYMXXR';
const BACKSTOP = 'CAQQR5SWBXKIGZKPBZDH3KM5GQ5GUTPKB7JAFCINLZBC5WXPJKRG3IM7';
const XLM = 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA';
const USTRY = 'CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR';
const MAINNET = 'Public Global Stellar Network ; September 2015';

// Values as read from mainnet on 2026-12-05 (YieldBlox V2), decoded with scValToNative.
const reserve = (asset: string, config: Record<string, unknown>, data: Record<string, bigint>) => ({ asset, config, data, scalar: 10_000_000n });
const XLM_RESERVE = reserve(
  XLM,
  { c_factor: 7_500_000, decimals: 7, enabled: true, index: 0, l_factor: 7_500_000, max_util: 7_000_000, r_base: 100_000, r_one: 400_000, r_three: 50_000_000, r_two: 3_000_000, reactivity: 20, supply_cap: 10_000_000_000_000_000n, util: 5_000_000 },
  { b_rate: 475_625_652_547n, b_supply: 13_809_382_485_391n, backstop_credit: 0n, d_rate: 1_004_920_857_625n, d_supply: 500_339_966_598n, ir_mod: 1_000_000n, last_time: 1_796_470_971n },
);
const USTRY_RESERVE = reserve(
  USTRY,
  { c_factor: 0, decimals: 7, enabled: true, index: 5, l_factor: 9_000_000, max_util: 8_000_000, r_base: 100_000, r_one: 200_000, r_three: 50_000_000, r_two: 1_000_000, reactivity: 20, supply_cap: 2_500_000_000_000n, util: 5_000_000 },
  { b_rate: 1_026_305_713_376n, b_supply: 357_398_709n, backstop_credit: 0n, d_rate: 1_058_169_448_061n, d_supply: 2_618_483n, ir_mod: 1_000_000n, last_time: 1_796_470_971n },
);

function fakeViewer(opts: { failPrice?: string; noPrice?: string; failBackstop?: boolean; rateLimited?: boolean } = {}): ContractViewer & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    latestLedger: async () => ({ sequence: 65_836_966, timestamp: 1_796_470_971 }),
    // The JSON shape the RPC ledger entry stringifies to (checked on mainnet).
    instanceStorage: async (c: string) =>
      c === POOL ? [{ key: { symbol: 'Admin' }, val: { address: 'GADMIN' } }, { key: { symbol: 'Backstop' }, val: { address: BACKSTOP } }] : null,
    async view(contract: string, fn: string, ...args: xdr.ScVal[]) {
      calls.push(`${contract.slice(0, 4)}.${fn}`);
      const arg = args[0] ? scValToNative(args[0]) : undefined;
      if (contract === POOL && fn === 'get_config') return { bstop_rate: 0, max_positions: 6, min_collateral: 50_000_000n, oracle: ORACLE, status: 3 };
      if (contract === POOL && fn === 'get_reserve_list') return [XLM, USTRY];
      if (contract === POOL && fn === 'get_reserve') return arg === XLM ? XLM_RESERVE : USTRY_RESERVE;
      if (contract === ORACLE && fn === 'decimals') return 7;
      if (contract === ORACLE && fn === 'base') return ['Stellar', 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'];
      if (contract === ORACLE && fn === 'lastprice') {
        const asset = (arg as [string, string])[1];
        if (asset === opts.failPrice) throw new SimulationError('Simulation failed: HostError');
        if (opts.rateLimited) throw new Error('Request failed with status code 429');
        if (asset === opts.noPrice) return null;
        return asset === XLM ? { price: 1_067_718n, timestamp: 1_796_470_800n } : { price: 10_790_780n, timestamp: 1_796_470_800n };
      }
      if (fn === 'name') return contract === XLM ? 'native' : 'USTRY:GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC';
      if (contract === BACKSTOP && fn === 'pool_data') {
        if (opts.failBackstop) throw new SimulationError('no pool');
        return { blnd: 0n, q4w_pct: 4_239_507n, shares: 1n, token_spot_price: 0n, tokens: 785_435_069_279_567n, usdc: 0n };
      }
      throw new Error(`unexpected ${contract}.${fn}`);
    },
  };
}

describe('verifiedSacName', () => {
  it('keeps a CODE:ISSUER name only for that asset SAC on the network', () => {
    expect(verifiedSacName(XLM, 'native', MAINNET)).toBe('native');
    // A custom token naming itself after XLM (or USTRY) is not believed.
    expect(verifiedSacName(USTRY, 'native', MAINNET)).toBeNull();
    expect(verifiedSacName(XLM, 'native', 'Test SDF Network ; September 2015')).toBeNull();
    expect(verifiedSacName(XLM, 'Anything', MAINNET)).toBeNull();
    expect(verifiedSacName(XLM, 42, MAINNET)).toBeNull();
    expect(verifiedSacName(XLM, 'native', null)).toBeNull();
  });
});

describe('readBlendPool', () => {
  it('reads config, reserves with 12-decimal rates, oracle prices and the backstop', async () => {
    const s = await readBlendPool(fakeViewer(), POOL, BACKSTOP, MAINNET);
    expect(s.config).toMatchObject({ oracle: ORACLE, status: 3, statusName: 'on ice', minCollateral: 50_000_000n, bstopRate: 0, maxPositions: 6 });
    expect(s.oracle).toEqual({ decimals: 7, base: 'Stellar:CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75', error: null });
    expect(s.ledger.timestamp).toBe(1_796_470_971);
    const xlm = s.reserves[0]!;
    expect(xlm.name).toBe('native');
    expect(xlm.config).toEqual({ decimals: 7, cFactor: 0.75, lFactor: 0.75, util: 0.5, maxUtil: 0.7, supplyCap: 10_000_000_000_000_000n, enabled: true });
    // 13,809,382,485,391 × 0.475625652547 = 6,568,100,… stroops of XLM.
    expect(xlm.totalSupply).toBe((13_809_382_485_391n * 475_625_652_547n) / 10n ** 12n);
    expect(xlm.totalLiabilities).toBe((500_339_966_598n * 1_004_920_857_625n) / 10n ** 12n);
    expect(xlm.price).toEqual({ raw: 1_067_718n, timestamp: 1_796_470_800 });
    expect(s.reserves[1]!.config.cFactor).toBe(0);
    expect(s.backstop).toMatchObject({ id: BACKSTOP, q4wShare: 0.4239507, tokenSpotPrice: 0, valueUsd: 0 });
  });

  it('separates a failed price call from a None price, and survives a backstop error', async () => {
    const s = await readBlendPool(fakeViewer({ failPrice: XLM, noPrice: USTRY, failBackstop: true }), POOL, BACKSTOP);
    expect(s.reserves[0]).toMatchObject({ price: null, priceError: expect.stringMatching(/HostError/) });
    expect(s.reserves[1]).toMatchObject({ price: null, priceError: null });
    expect(s.backstop).toBeNull();
    expect(s.backstopError).toMatch(/no pool/);
  });

  it('stops on a transport error instead of reporting a missing price', async () => {
    await expect(readBlendPool(fakeViewer({ rateLimited: true }), POOL, BACKSTOP)).rejects.toThrow(/429/);
  });

  it('reads the backstop address from the pool when none is given', async () => {
    const s = await readBlendPool(fakeViewer(), POOL);
    expect(s.backstop?.id).toBe(BACKSTOP);
  });

  it('skips the backstop when told to', async () => {
    const v = fakeViewer();
    const s = await readBlendPool(v, POOL, null);
    expect(s.backstop).toBeNull();
    expect(v.calls.some((c) => c.endsWith('pool_data'))).toBe(false);
  });
});

describe('Blend decoding', () => {
  it('values the backstop at tokens × spot price', () => {
    const b = parseBackstopData(BACKSTOP, { tokens: 50_000_000_000n, token_spot_price: 1_250_000n, q4w_pct: 0n, shares: 1n, blnd: 0n, usdc: 0n });
    expect(b.valueUsd).toBeCloseTo(5_000 * 0.125, 9);
  });

  it('rejects data that is not a Blend struct', () => {
    expect(() => reserveTotals([1, 2])).toThrow(/ReserveData is not a struct/);
    expect(() => reserveTotals({ b_supply: 'x', b_rate: 1n, d_supply: 1n, d_rate: 1n })).toThrow(/b_supply is not an integer/);
  });
});
