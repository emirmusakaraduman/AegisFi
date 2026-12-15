import { describe, expect, it, vi } from 'vitest';
import { RpcSorobanReader, SimulationError } from '../src/soroban.ts';

const ORACLE = 'CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M';
const ASSET = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75';

/** A reader whose `view` answers from a table; an Error value is thrown. */
function reader(answers: Record<string, unknown>) {
  const r = new RpcSorobanReader('http://localhost:1', 'Test SDF Network ; September 2015');
  vi.spyOn(r, 'view').mockImplementation(async (_c: string, fn: string) => {
    const a = answers[fn];
    if (a instanceof Error) throw a;
    return a;
  });
  return r;
}
const LAST = { price: 108_000_000_000_000n, timestamp: 1_800_000_000n };

describe('oracle resolution read', () => {
  it('a contract without resolution() is null, not an error (admin-fed oracles)', async () => {
    const q = await reader({ lastprice: LAST, decimals: 14, base: ['Stellar', ASSET], resolution: new SimulationError('no such function') }).readOracleLastPrice(ORACLE, ASSET);
    expect(q).toMatchObject({ resolution: null, decimals: 14 });
  });

  it('a network failure on resolution() is raised, never turned into a missing resolution', async () => {
    const r = reader({ lastprice: LAST, decimals: 14, base: ['Stellar', ASSET], resolution: new Error('fetch failed: ECONNRESET') });
    await expect(r.readOracleLastPrice(ORACLE, ASSET)).rejects.toThrow(/ECONNRESET/);
  });

  it('reads a present resolution', async () => {
    const q = await reader({ lastprice: LAST, decimals: 14, base: ['Stellar', ASSET], resolution: 300 }).readOracleLastPrice(ORACLE, ASSET);
    expect(q?.resolution).toBe(300);
  });
});
