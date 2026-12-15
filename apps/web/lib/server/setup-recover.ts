/** Recovery: a deploy that went through but whose answer the browser lost. */
import { StrKey, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { addr } from '@aegisfi/testnet-scripts';
import { BadRequest } from './errors.ts';
import { env } from './env.ts';
import { asRecord, parseWith, recoverBody } from './schemas.ts';
import { chain, stack } from './setup-common.ts';
import { deploySalt, parsePlan } from './setup-plan.ts';

interface HorizonOp {
  type: string;
  transaction_hash: string;
  transaction_successful?: boolean;
  parameters?: { value: string; type: string }[];
}

/**
 * Find the pool this wallet deployed for this plan: the wallet's recent
 * operations on Horizon (successful only), the factory `deploy` call with this
 * plan's salt, and its return value from Soroban RPC (kept for the RPC's
 * history window, 7 days by default). Checked with the factory's `is_pool`.
 */
export async function recover(raw: unknown): Promise<{ pool: string | null; hash: string | null; detail: string }> {
  const r = parseWith(recoverBody, asRecord(raw));
  const address = r.address;
  const plan = parsePlan(r.plan);
  const s = stack();
  const c = chain();
  const salt = deploySalt(address, plan).toString('base64');
  const horizon = (env()['HORIZON_URL'] ?? 'https://horizon-testnet.stellar.org').replace(/\/+$/, '');
  let url: string | null = `${horizon}/accounts/${address}/operations?order=desc&limit=200`;
  for (let page = 0; page < 5 && url; page++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (res.status === 404) return { pool: null, hash: null, detail: 'the wallet has no history on testnet' };
    if (!res.ok) throw new BadRequest(`Horizon returned HTTP ${res.status}`);
    const body = (await res.json()) as { _embedded?: { records?: HorizonOp[] }; _links?: { next?: { href?: string } } };
    const records = body._embedded?.records ?? [];
    for (const op of records) {
      if (op.type !== 'invoke_host_function' || op.transaction_successful === false) continue;
      const p = op.parameters ?? [];
      if (p.length < 5) continue;
      const contractId = scValToNative(xdr.ScVal.fromXDR(p[0]!.value, 'base64'));
      const fn = scValToNative(xdr.ScVal.fromXDR(p[1]!.value, 'base64'));
      if (contractId !== s.poolFactory || fn !== 'deploy') continue;
      const saltArg = scValToNative(xdr.ScVal.fromXDR(p[4]!.value, 'base64')) as unknown;
      if (!(saltArg instanceof Uint8Array) || Buffer.from(saltArg).toString('base64') !== salt) continue;
      const tx = await c.server.getTransaction(op.transaction_hash);
      if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS || !tx.returnValue) {
        return { pool: null, hash: op.transaction_hash, detail: `the deploy is tx ${op.transaction_hash}, but the RPC no longer has its result: open it in the explorer` };
      }
      const pool = scValToNative(tx.returnValue);
      if (typeof pool !== 'string' || !StrKey.isValidContract(pool) || (await c.view(s.poolFactory, 'is_pool', addr(pool))) !== true) {
        throw new BadRequest(`tx ${op.transaction_hash} did not return a factory pool`);
      }
      return { pool, hash: op.transaction_hash, detail: 'found the deploy of this plan' };
    }
    url = records.length === 200 ? (body._links?.next?.href ?? null) : null;
  }
  return { pool: null, hash: null, detail: 'no deploy of this plan from this wallet in its recent history' };
}
