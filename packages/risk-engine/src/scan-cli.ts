#!/usr/bin/env node
/**
 * Pool scan CLI: a read-only safety score for existing Blend v2 pools.
 *
 *   node --conditions=aegisfi-source src/scan-cli.ts --network mainnet --pool YieldBloxV2
 *
 * Reads the pool, its oracle and backstop over Soroban RPC, analyzes every
 * collateral reserve's market with the analyzer (Horizon + RPC), and scores
 * the pool (src/pool-scan.ts). Nothing is signed or sent.
 *
 * Exit codes: 0 grade A–C, 1 grade D or F, 2 bad input, 3 other errors.
 */
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { InputError, isOracleKind, type OracleKind } from '@aegisfi/analyzer';
import { ConfigError, DEFAULT_CONFIG_PATH, loadRiskConfig } from './config.ts';
import { scanSummary, type PoolScanReport } from './pool-scan.ts';
import { BLEND_MAINNET, resolvePool, runPoolScan } from './scan-run.ts';

export { BLEND_MAINNET, collateralMarkets, resolvePool } from './scan-run.ts';

export const USAGE = `Usage: scan-pool --network mainnet|testnet --pool <C... | name> [--pool ...] [options]

Scores existing Blend v2 pools (read-only): oracle prices and their age,
what a k× pump of each collateral's oracle price could borrow and what it
would cost on the cheapest Stellar venue, supply caps, backstop.

  --network <name>        mainnet (default) or testnet
  --pool <C...|name>      pool address, or on mainnet: ${Object.keys(BLEND_MAINNET.pools).join(', ')} (repeatable)
  --backstop <C...>       backstop to value (default: the one stored in the pool)
  --oracle-kind <kind>    what the pool's oracle is made from: dex, aggregated, admin, unknown
  --no-markets            do not analyze collateral markets (no manipulation costs)
  --config <path>         risk config (default: ${DEFAULT_CONFIG_PATH})
  --out <file>            write the JSON report(s) there
  --json                  print JSON instead of the summary
  -h, --help

Exit codes: 0 grade A–C, 1 grade D or F (any pool), 2 bad input, 3 other errors.
`;

export async function main(argv: string[]): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        network: { type: 'string', default: 'mainnet' },
        pool: { type: 'string', multiple: true },
        backstop: { type: 'string' },
        'oracle-kind': { type: 'string' },
        'no-markets': { type: 'boolean', default: false },
        config: { type: 'string' },
        out: { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
    }));
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  try {
    const network = values.network;
    if (network !== 'mainnet' && network !== 'testnet') throw new InputError('--network must be mainnet or testnet');
    if (!values.pool || values.pool.length === 0) throw new InputError('--pool is required');
    const oracleKind = values['oracle-kind'];
    if (oracleKind !== undefined && !isOracleKind(oracleKind)) throw new InputError('--oracle-kind must be dex, aggregated, admin or unknown');
    const config = loadRiskConfig(values.config);
    // Fail on a bad pool name before any network call.
    for (const p of values.pool) resolvePool(network, p);
    const reports: PoolScanReport[] = [];
    for (const pool of values.pool) {
      reports.push(
        await runPoolScan({
          network,
          pool,
          config,
          backstop: values.backstop,
          oracleKind: oracleKind as OracleKind | undefined,
          markets: !values['no-markets'],
          log: (line) => process.stderr.write(`${line}
`),
        }),
      );
    }

    const json = `${JSON.stringify(reports.length === 1 ? reports[0] : reports, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`;
    if (values.out) {
      writeFileSync(values.out, json);
      process.stderr.write(`Report written to ${values.out}\n`);
    }
    process.stdout.write(values.json ? json : reports.map(scanSummary).join('\n'));
    return reports.some((r) => r.grade === 'D' || r.grade === 'F') ? 1 : 0;
  } catch (e) {
    if (e instanceof InputError || e instanceof ConfigError) {
      process.stderr.write(`Error: ${e.message}\n\n${USAGE}`);
      return 2;
    }
    process.stderr.write(`scan-pool: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    return 3;
  }
}

if (import.meta.main) main(process.argv.slice(2)).then((code) => (process.exitCode = code));
