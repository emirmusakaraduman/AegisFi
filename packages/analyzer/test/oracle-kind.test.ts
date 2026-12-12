import type { xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import type { ContractViewer } from '../src/blend.ts';
import { detectOracleKind } from '../src/oracle-kind.ts';
import { SimulationError } from '../src/soroban.ts';

const AGG = 'CAGG';
const AGG2 = 'CAGG2';
const DEX = 'CDEX';
const CEX = 'CCEX';
const ADMIN_FED = 'CADMIN';

type Answers = Record<string, Record<string, unknown>>;

const USDC_SAC = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75';

const FEEDS: Answers = {
  [DEX]: { resolution: 300, base: ['Stellar', USDC_SAC], assets: [['Stellar', 'CA'], ['Stellar', 'CB']] },
  [CEX]: { resolution: 300, base: ['Other', 'USD'], assets: [['Other', 'XLM'], ['Other', 'EURC']] },
  // SEP-40 without `resolution`: how an admin-fed or custom oracle looks.
  [ADMIN_FED]: { base: ['Stellar', USDC_SAC], assets: [['Stellar', 'CA']] },
};

const agg = (...addresses: string[]) => addresses.map((address, index) => ({ address, decimals: 14, index, resolution: 300 }));

function viewer(answers: Answers, failWith?: Error): ContractViewer {
  return {
    latestLedger: async () => ({ sequence: 1, timestamp: 1 }),
    instanceStorage: async () => null,
    async view(contract: string, fn: string, ..._args: xdr.ScVal[]) {
      if (failWith) throw failWith;
      const value = answers[contract]?.[fn];
      // What a missing function looks like to the RPC reader: a failed simulation.
      if (value === undefined) throw new SimulationError(`no ${fn} on ${contract}`);
      return value;
    },
  };
}

describe('detectOracleKind', () => {
  it('reads an aggregator over the Reflector DEX feed as dex', async () => {
    const d = await detectOracleKind(viewer({ ...FEEDS, [AGG]: { oracles: agg(DEX) } }), AGG);
    expect(d?.kind).toBe('dex');
    expect(d?.basis).toContain('oracle-aggregator');
  });

  it('reads an aggregator over the Reflector CEX/FX feed as aggregated', async () => {
    expect((await detectOracleKind(viewer({ ...FEEDS, [AGG]: { oracles: agg(CEX) } }), AGG))?.kind).toBe('aggregated');
  });

  it('reads a bare Reflector feed by its base and assets', async () => {
    expect((await detectOracleKind(viewer(FEEDS), DEX))?.kind).toBe('dex');
    expect((await detectOracleKind(viewer(FEEDS), CEX))?.kind).toBe('aggregated');
  });

  it('is unknown when a DEX feed sits next to a CEX feed (it can still be pushed through the DEX one)', async () => {
    expect(await detectOracleKind(viewer({ ...FEEDS, [AGG]: { oracles: agg(CEX, DEX) } }), AGG)).toBeNull();
  });

  it('is unknown when any feed is not recognised', async () => {
    expect(await detectOracleKind(viewer({ ...FEEDS, [AGG]: { oracles: agg(CEX, ADMIN_FED) } }), AGG)).toBeNull();
    expect(await detectOracleKind(viewer(FEEDS), ADMIN_FED)).toBeNull();
  });

  it('is unknown for mixed assets in one feed, an empty aggregator and an unknown contract', async () => {
    const mixed = { resolution: 300, base: ['Other', 'USD'], assets: [['Other', 'XLM'], ['Stellar', 'CA']] };
    expect(await detectOracleKind(viewer({ CMIX: mixed }), 'CMIX')).toBeNull();
    expect(await detectOracleKind(viewer({ [AGG]: { oracles: [] } }), AGG)).toBeNull();
    expect(await detectOracleKind(viewer({}), 'CNONE')).toBeNull();
  });

  it('follows one nested aggregator but not a deeper chain', async () => {
    const nested = { ...FEEDS, [AGG]: { oracles: agg(AGG2) }, [AGG2]: { oracles: agg(CEX) } };
    expect((await detectOracleKind(viewer(nested), AGG))?.kind).toBe('aggregated');
    const deep = { ...nested, [AGG2]: { oracles: agg('CAGG3') }, CAGG3: { oracles: agg(CEX) } };
    expect(await detectOracleKind(viewer(deep), AGG)).toBeNull();
  });

  it('lets a transport error through instead of calling the oracle unknown', async () => {
    await expect(detectOracleKind(viewer({}, new Error('Request failed with status code 429')), AGG)).rejects.toThrow(/429/);
  });
});
