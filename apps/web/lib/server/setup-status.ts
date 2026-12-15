/** Status: what is on chain for a wallet and its pool. */
import { addr, backstopThresholdMet } from '@aegisfi/testnet-scripts';
import { BadRequest } from './errors.ts';
import { env } from './env.ts';
import { asRecord, parseWith, statusBody } from './schemas.ts';
import { account, chain, contract, stack } from './setup-common.ts';
import { parsePlan } from './setup-plan.ts';

export interface PoolStatusView {
  account: { exists: boolean; xlm: string | null; lp: string | null };
  pool: null | {
    id: string;
    status: number;
    oracleIsAdapter: boolean;
    minCollateral: string;
    reserves: { asset: string; label: string; c_factor: number; l_factor: number; util: number; max_util: number; supply_cap: string; matchesPlan: boolean }[];
    backstop: { lp: string; blnd: string; usdc: string; thresholdMet: boolean };
    rwaAuthorized: boolean;
  };
}

export async function status(raw: unknown): Promise<PoolStatusView> {
  const r = parseWith(statusBody, asRecord(raw));
  const s = stack();
  const c = chain();
  const out: PoolStatusView = { account: { exists: false, xlm: null, lp: null }, pool: null };
  if (r.address) {
    const address = account(r.address);
    try {
      const acc = await c.server.getAccount(address);
      out.account.exists = Boolean(acc);
      const horizon = (env()['HORIZON_URL'] ?? 'https://horizon-testnet.stellar.org').replace(/\/+$/, '');
      const res = await fetch(`${horizon}/accounts/${address}`, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) {
        const body = (await res.json()) as { balances?: { asset_type: string; balance: string }[] };
        out.account.xlm = body.balances?.find((b) => b.asset_type === 'native')?.balance ?? null;
      }
      out.account.lp = String(await c.view(s.comet, 'balance', addr(address)));
    } catch {
      // account not funded yet
    }
  }
  if (r.pool) {
    const pool = contract(r.pool, 'pool');
    const plan = r.plan ? parsePlan(r.plan) : null;
    const config = (await c.view(pool, 'get_config')) as { oracle: string; status: number; min_collateral: bigint };
    const list = (await c.view(pool, 'get_reserve_list')) as string[];
    if (!Array.isArray(list) || list.length > 64) throw new BadRequest('not a Blend pool');
    const reserves = [];
    for (const id of list) {
      const res = (await c.view(pool, 'get_reserve', addr(id))) as { config: Record<string, bigint | number | boolean> };
      const label = id === s.usdc ? 'USDC' : id === s.rwa.sac ? s.rwa.code : id;
      const want = id === s.usdc ? plan?.usdcReserve : id === s.rwa.sac ? plan?.rwaReserve : undefined;
      const fields = ['decimals', 'c_factor', 'l_factor', 'util', 'max_util', 'r_base', 'r_one', 'r_two', 'r_three', 'reactivity', 'supply_cap', 'enabled'] as const;
      reserves.push({
        asset: id,
        label,
        c_factor: Number(res.config['c_factor']),
        l_factor: Number(res.config['l_factor']),
        util: Number(res.config['util']),
        max_util: Number(res.config['max_util']),
        supply_cap: String(res.config['supply_cap']),
        matchesPlan: want ? fields.every((f) => String(res.config[f]) === String(want[f])) : false,
      });
    }
    const data = (await c.view(s.backstop, 'pool_data', addr(pool))) as { blnd: bigint; usdc: bigint; tokens: bigint };
    out.pool = {
      id: pool,
      status: Number(config.status),
      oracleIsAdapter: config.oracle === s.adapter,
      minCollateral: String(config.min_collateral),
      reserves,
      backstop: { lp: String(data.tokens), blnd: String(data.blnd), usdc: String(data.usdc), thresholdMet: backstopThresholdMet(BigInt(data.blnd), BigInt(data.usdc)) },
      rwaAuthorized: (await c.view(s.rwa.sac, 'authorized', addr(pool))) === true,
    };
  }
  return out;
}
