/**
 * Read a pool deployed from screen 4 straight from testnet (not through the app)
 * and check what the deployment promises.
 *
 *   node apps/web/e2e/verify-pool.ts <pool C...> <admin G...>
 */
import { readFileSync } from 'node:fs';
import { Account, Address, BASE_FEE, Contract, Networks, TransactionBuilder, nativeToScVal, rpc, scValToNative, type xdr } from '@stellar/stellar-sdk';

const RPC = 'https://soroban-testnet.stellar.org';
const [pool, admin] = process.argv.slice(2);
if (!pool || !admin) throw new Error('usage: verify-pool.ts <pool> <admin>');

const state = JSON.parse(readFileSync(new URL('../../../scripts/testnet/deployments/testnet.local.json', import.meta.url), 'utf8')) as Record<string, string>;
const envText = readFileSync(new URL('../../../.env', import.meta.url), 'utf8');
const adapter = /^AEGIS_ADAPTER_ID=(C[A-Z2-7]{55})\s*$/m.exec(envText)?.[1];
if (!adapter) throw new Error('AEGIS_ADAPTER_ID is missing from .env');
for (const k of ['poolFactory', 'backstop', 'usdc', 'rwaSac']) if (!/^C[A-Z2-7]{55}$/.test(state[k] ?? '')) throw new Error(`Phase 4 state has no ${k}`);
if (!/^C[A-Z2-7]{55}$/.test(pool) || !/^G[A-Z2-7]{55}$/.test(admin)) throw new Error('usage: verify-pool.ts <pool C...> <admin G...>');
const server = new rpc.Server(RPC);

async function view(contract: string, fn: string, ...args: xdr.ScVal[]): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(admin!, '0'), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET }).addOperation(new Contract(contract).call(fn, ...args)).setTimeout(30).build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error(`${fn} failed`);
  return scValToNative(sim.result.retval);
}
const addr = (a: string) => nativeToScVal(Address.fromString(a), { type: 'address' });

const checks: [string, unknown, unknown][] = [];
const config = (await view(pool, 'get_config')) as { oracle: string; status: number; min_collateral: bigint };
checks.push(['made by the AegisFi factory', await view(state['poolFactory']!, 'is_pool', addr(pool)), true]);
checks.push(['admin is the wallet', await view(pool, 'get_admin'), admin]);
checks.push(['oracle is the AegisFi adapter', config.oracle, adapter]);
checks.push(['status 0 (admin active)', Number(config.status), 0]);
const reserves = (await view(pool, 'get_reserve_list')) as string[];
checks.push(['reserves: USDC + RWA', [...reserves].sort().join(','), [state['usdc'], state['rwaSac']].sort().join(',')]);
const rwa = (await view(pool, 'get_reserve', addr(state['rwaSac']!))) as { config: Record<string, unknown> };
checks.push(['RWA l_factor 0 (cannot be borrowed)', Number(rwa.config['l_factor']), 0]);
const usdc = (await view(pool, 'get_reserve', addr(state['usdc']!))) as { config: Record<string, unknown> };
checks.push(['USDC c_factor 0.95 / l_factor 1 (fixed base)', `${Number(usdc.config['c_factor'])}/${Number(usdc.config['l_factor'])}`, '9500000/10000000']);
checks.push(['RWA authorized for the pool', await view(state['rwaSac']!, 'authorized', addr(pool)), true]);
const bs = (await view(state['backstop']!, 'pool_data', addr(pool))) as { tokens: bigint };
checks.push(['backstop LP ≥ 50,001', BigInt(bs.tokens) >= 500_010_000_000n, true]);

let ok = true;
for (const [what, got, want] of checks) {
  const pass = got === want;
  ok &&= pass;
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${what}${pass ? '' : `: got ${String(got)}, want ${String(want)}`}`);
}
console.log(`RWA c_factor ${Number(rwa.config['c_factor']) / 1e7}, supply_cap ${Number(BigInt(String(rwa.config['supply_cap'])) / 10_000_000n)} tokens, min_collateral ${config.min_collateral}`);
process.exitCode = ok ? 0 : 1;
