#!/usr/bin/env node
/**
 * Read-only check of the Reflector Pulse oracles on TESTNET (docs/INTERFACES.md §33):
 * does each feed answer, in which base and decimals, and does it price the asset
 * the AegisFi adapter would ask for? Sends nothing, needs no key.
 *
 *   node scripts/testnet/src/reflector-check.ts [XLM]
 *
 * Why it exists: the adapter asks its source for `Stellar(<token SAC>)` (the
 * same key Blend uses). The testnet CEX/DEX feed prices `Other(<symbol>)`, the
 * testnet DEX feed prices a fixed list of `Stellar(...)` assets: neither prices
 * the testnet native XLM SAC under `Stellar(...)`, so the adapter cannot use
 * them as `source_oracle` for XLM without a contract change (symbol mapping).
 */
import { Asset, Networks } from '@stellar/stellar-sdk';
import { Soroban, sep40AssetScVal, testnetSettings } from './soroban.ts';

/** Reflector public oracles on testnet, from developers.stellar.org/docs/data/oracles/oracle-providers (verified on chain 2026-12-17). */
export const REFLECTOR_TESTNET = {
  stellarDex: 'CAVLP5DH2GJPZMVO7IJY4CVOD5MWEFTJFVPD2YY2FQXOQHRGHK4D6HLP',
  externalCexDex: 'CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63',
  fiat: 'CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W',
} as const;

const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

async function main(): Promise<void> {
  const symbol = process.argv[2] ?? 'XLM';
  const soroban = new Soroban(testnetSettings({ STELLAR_NETWORK: 'testnet', NETWORK_PASSPHRASE: Networks.TESTNET, RPC_URL: 'https://soroban-testnet.stellar.org', FRIENDBOT_URL: 'unused' }));
  const sac = Asset.native().contractId(Networks.TESTNET);
  console.log(`testnet native XLM SAC: ${sac}`);
  for (const [name, id] of Object.entries(REFLECTOR_TESTNET)) {
    console.log(`\n${name} ${id}`);
    const call = async (fn: string, ...args: Parameters<Soroban['view']> extends [string, string, ...infer R] ? R : never) => {
      try {
        return await soroban.view(id, fn, ...args);
      } catch (e) {
        return `ERR ${String(e).slice(0, 100)}`;
      }
    };
    const assets = await call('assets');
    console.log(`  base ${show(await call('base'))}  decimals ${show(await call('decimals'))}  resolution ${show(await call('resolution'))}  last_timestamp ${show(await call('last_timestamp'))}`);
    console.log(`  assets: ${Array.isArray(assets) ? assets.length : '?'}`);
    console.log(`  lastprice Other(${symbol}): ${show(await call('lastprice', sep40AssetScVal({ kind: 'other', symbol })))}`);
    console.log(`  lastprice Stellar(native SAC): ${show(await call('lastprice', sep40AssetScVal({ kind: 'stellar', address: sac })))}`);
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(2);
});
