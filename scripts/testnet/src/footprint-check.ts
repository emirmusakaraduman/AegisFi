#!/usr/bin/env node
/**
 * Does `lastprice`'s footprint depend on the source price? (testnet only)
 *
 *   node --env-file-if-exists=../../.env src/footprint-check.ts [--asset C...]
 *
 * A Blend transaction is simulated once and sent later; the footprint it
 * carries is fixed at simulation time. If the source price crosses a band
 * between the two, `lastprice` may read ledger entries the simulation did not
 * list (the source's price history, the stored last good price, the NAV
 * oracle) and the transaction fails exactly when a pump needs liquidating.
 *
 * This script simulates `lastprice(asset)` with the mock source price in the
 * band, above the hard band and below the lower band, and lists the entries
 * each state reads that the in-band simulation did not. It WRITES to the mock
 * source oracle (ADMIN_SECRET, MOCK_ORACLE_ID) and puts the original price
 * back at the end.
 *
 * Exit 1 when the ABOVE-band state reads an entry the in-band simulation lacks:
 * that is the pump case, the one liquidations must survive. A fall below the
 * lower band also reads the NAV oracle (D17, only then); that is reported as a
 * note, because a fall between simulation and sending makes the sender
 * simulate again rather than locking anything.
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Account, BASE_FEE, Contract, Keypair, StrKey, TransactionBuilder, rpc, type xdr } from '@stellar/stellar-sdk';
import { i128, u64 } from './blend.ts';
import { EnvFile } from './env-file.ts';
import { Soroban, sep40AssetScVal, testnetSettings } from './soroban.ts';
import { asConfig, asPrice } from './status.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const log = (m: string) => process.stdout.write(`${m}\n`);

/** A footprint key in stellar-sdk 17's JSON form (the SDK's own SEP-51 shape), as one string. */
const asJson = (k: unknown): string => JSON.stringify(k, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));

/** A short readable form of a footprint key. */
function describeKey(k: unknown): string {
  const j = JSON.parse(asJson(k)) as { contract_data?: { contract?: string; key?: unknown }; contract_code?: { hash?: string } };
  if (j.contract_data) return `${String(j.contract_data.contract).slice(0, 8)}… data ${JSON.stringify(j.contract_data.key).slice(0, 100)}`;
  if (j.contract_code) return `code ${String(j.contract_code.hash).slice(0, 12)}…`;
  return asJson(k).slice(0, 100);
}

async function footprint(soroban: Soroban, adapterId: string, asset: xdr.ScVal): Promise<Map<string, string>> {
  const source = new Account(Keypair.random().publicKey(), '0');
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: soroban.passphrase }).addOperation(new Contract(adapterId).call('lastprice', asset)).setTimeout(30).build();
  const sim = await soroban.server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`simulation failed: ${String(sim.error).slice(0, 300)}`);
  const fp = sim.transactionData.build().resources.footprint;
  const out = new Map<string, string>();
  for (const k of [...fp.readOnly, ...fp.readWrite]) out.set(asJson(k), describeKey(k));
  return out;
}

async function ledgerTime(soroban: Soroban): Promise<number> {
  const latest = await soroban.server.getLatestLedger();
  const page = await soroban.server.getLedgers({ startLedger: latest.sequence, pagination: { limit: 1 } });
  return Number(page.ledgers[0]?.ledgerCloseTime);
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { asset: { type: 'string' } } });
  const envFile = new EnvFile(join(ROOT, '.env'));
  const env = { ...envFile.read(), ...process.env };
  const adapterId = env['AEGIS_ADAPTER_ID'] ?? '';
  const mockId = env['MOCK_ORACLE_ID'] ?? '';
  const adminSecret = env['ADMIN_SECRET'] ?? '';
  if (!StrKey.isValidContract(adapterId) || !StrKey.isValidContract(mockId) || !StrKey.isValidEd25519SecretSeed(adminSecret)) {
    process.stderr.write('AEGIS_ADAPTER_ID, MOCK_ORACLE_ID and ADMIN_SECRET must be set in .env\n');
    return 2;
  }
  const soroban = new Soroban(testnetSettings(env));
  const admin = Keypair.fromSecret(adminSecret);
  const list = (await soroban.view(adapterId, 'assets')) as unknown[];
  const token = values.asset ?? list.map((x) => (Array.isArray(x) && x[0] === 'Stellar' ? String(x[1]) : null)).find((x): x is string => x !== null && x !== undefined);
  if (!token) throw new Error('the adapter has no Stellar asset');
  const asset = sep40AssetScVal({ kind: 'stellar', address: token });
  const cfg = asConfig(await soroban.view(adapterId, 'asset_config', asset));
  if (!cfg || cfg.mode !== 'Guarded') throw new Error('the asset is not Guarded');
  const original = asPrice(await soroban.view(mockId, 'lastprice', asset));
  const ref = cfg.ref_price;
  const hardBand = BigInt(cfg.hard_band_bps);
  const write = async (price: bigint) => {
    await soroban.invoke(admin, mockId, 'set_price', [asset, i128(price), u64(await ledgerTime(soroban))], `mock set_price ${price}`);
  };

  const states: [string, bigint][] = [
    ['in band', ref],
    ['above the hard band', (ref * (10_000n + hardBand + 500n)) / 10_000n],
    ['below the lower band', (ref * (10_000n - BigInt(cfg.low_band_bps) - 500n)) / 10_000n],
  ];
  const seen: [string, Map<string, string>][] = [];
  try {
    for (const [name, price] of states) {
      await write(price);
      seen.push([name, await footprint(soroban, adapterId, asset)]);
      log(`${name.padEnd(22)} source ${price}  footprint ${seen[seen.length - 1]![1].size} entries`);
    }
  } finally {
    // Put the demo price back (at the current time, so it is fresh).
    await write(original?.price ?? ref);
    log(`mock price restored to ${original?.price ?? ref}`);
  }

  const base = seen[0]![1];
  let pumpMissing = 0;
  for (const [i, [name, fp]] of seen.slice(1).entries()) {
    const extra = [...fp].filter(([k]) => !base.has(k));
    log(`\n${name}: ${extra.length} entr${extra.length === 1 ? 'y' : 'ies'} the in-band simulation does not list`);
    for (const [, d] of extra) log(`  + ${d}`);
    if (i === 0) pumpMissing = extra.length;
    else if (extra.length > 0) log('  note: a fall below the lower band reads the NAV oracle (D17); a transaction simulated before the fall must be simulated again.');
  }
  log(pumpMissing === 0 ? '\nOK: a jump above the hard band adds nothing to the footprint, so a transaction simulated in band still runs.' : '\nFAIL: a jump above the hard band reads entries the in-band simulation lacks; a transaction simulated in band can fail after a pump.');
  return pumpMissing === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    process.stderr.write(`footprint-check: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(2);
  },
);
