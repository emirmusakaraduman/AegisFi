/** Request bodies are parsed by zod schemas at the edge; errors keep the messages callers always got. */
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/server/env.ts', async (orig) => ({ ...(await orig<typeof import('../lib/server/env.ts')>()), env: () => ({}) }));

const { BadRequest } = await import('../lib/server/errors.ts');
const { addressBody, asRecord, guardPrepareBody, navBody, parseWith, prepareBody, serviceBody, statusBody, xdrBody } = await import('../lib/server/schemas.ts');
const { parseAnalyzeRequest } = await import('../lib/server/analysis.ts');
const { parseScanRequest } = await import('../lib/server/scan.ts');
const { handle } = await import('../lib/server/http.ts');

const G = Keypair.random().publicKey();
const C = StrKey.encodeContract(Buffer.alloc(32, 3));

describe('parseWith / asRecord', () => {
  it('turns the first issue into a BadRequest', () => {
    expect(() => parseWith(addressBody, { address: 'GABC' })).toThrow(BadRequest);
    expect(() => parseWith(addressBody, { address: 'GABC' })).toThrow('address must be a Stellar account (G...)');
    expect(parseWith(addressBody, { address: G })).toEqual({ address: G });
  });
  it('a missing body is an empty object; a non-object is refused', () => {
    expect(asRecord(null)).toEqual({});
    expect(asRecord(undefined)).toEqual({});
    for (const bad of ['x', 5, [], [1]]) expect(() => asRecord(bad)).toThrow('body must be a JSON object');
  });
});

describe('route bodies', () => {
  const steps = new Set(['deploy', 'set-rwa']);
  it('prepare: step, address and the optional pool', () => {
    expect(parseWith(prepareBody(steps), { step: 'deploy', address: G, plan: {} })).toMatchObject({ step: 'deploy', address: G });
    expect(() => parseWith(prepareBody(steps), { step: 'fund-lp', address: G })).toThrow('unknown wallet step fund-lp');
    expect(() => parseWith(prepareBody(steps), { step: 'deploy', address: 'x' })).toThrow('Stellar account');
    expect(() => parseWith(prepareBody(steps), { step: 'deploy', address: G, pool: 5 })).toThrow('pool must be a contract');
  });
  it('status: both parts optional, null and missing alike', () => {
    expect(parseWith(statusBody, {})).toEqual({});
    expect(parseWith(statusBody, { address: null, pool: C })).toMatchObject({ pool: C });
  });
  it('service: a union on the action', () => {
    expect(parseWith(serviceBody, { action: 'fund-lp', address: G })).toMatchObject({ action: 'fund-lp' });
    expect(parseWith(serviceBody, { action: 'authorize', pool: C })).toMatchObject({ action: 'authorize' });
    expect(() => parseWith(serviceBody, { action: 'rm -rf' })).toThrow('unknown action');
    expect(() => parseWith(serviceBody, { action: 'authorize', pool: G })).toThrow('pool must be a contract address');
  });
  it('xdr, guard step and nav request', () => {
    expect(() => parseWith(xdrBody, {})).toThrow('xdr must be a testnet transaction');
    expect(() => parseWith(guardPrepareBody(['apply']), { step: 'burn', address: G })).toThrow('unknown guard step burn');
    expect(parseWith(navBody, { contractId: ` ${C} ` }).contractId).toBe(C);
    expect(() => parseWith(navBody, { contractId: 'nope' })).toThrow('contractId must be a contract address');
  });
  it('analyze and scan requests keep their messages', () => {
    expect(() => parseAnalyzeRequest({ network: 'dogecoin', asset: 'A:B' })).toThrow('network must be mainnet or testnet');
    expect(() => parseAnalyzeRequest({ network: 'mainnet', asset: 5 })).toThrow('asset must be CODE:ISSUER');
    expect(() => parseAnalyzeRequest('x')).toThrow('body must be a JSON object');
    expect(() => parseScanRequest({ network: 'mainnet', pool: 'nope' })).toThrow('pool must be a contract address');
    expect(parseScanRequest({ network: 'testnet', pool: C }).pool).toBe(C);
  });
});

describe('a 500 does not leak the error', () => {
  it('answers with a generic message and a reference; the detail goes to the log under the same id', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await handle(new Request('http://127.0.0.1:3000/api/x', { headers: { host: '127.0.0.1:3000' } }), () => {
      throw new Error('connect ECONNREFUSED 10.0.0.5:5432 with password hunter2');
    });
    expect(res.status).toBe(500);
    const json = (await res.json()) as { error: string; requestId: string };
    expect(json.requestId).toMatch(/^[0-9a-f]{8}$/);
    expect(json.error).toContain(json.requestId);
    expect(JSON.stringify(json)).not.toMatch(/ECONNREFUSED|hunter2|10\.0\.0\.5/);
    expect(String(err.mock.calls[0]![0])).toContain(json.requestId);
    expect(String(err.mock.calls[0]![1])).toContain('hunter2');
    err.mockRestore();
  });
});
