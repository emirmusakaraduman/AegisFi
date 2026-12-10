#!/usr/bin/env node
/**
 * Weekly Blend pool safety table (read-only):
 *
 *   node --conditions=aegisfi-source src/table-cli.ts [--out ../../apps/web/data/pool-table.json]
 *
 * Scans every pool in config/pool-table.json whose code hash is a known Blend
 * v2 pool hash, and writes one table (src/pool-table.ts). The previous file at
 * --out supplies last week's grades and the history. Nothing is signed or sent.
 *
 * Exit codes: 0 written, 2 bad input, 3 other errors. A pool that cannot be
 * scanned is a row with its error, not a failure.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { RpcSorobanReader, networkConfig } from '@aegisfi/analyzer';
import { loadRiskConfig } from './config.ts';
import { buildPoolTable, parsePoolTableConfig, readPreviousTable, type ScanOutcome } from './pool-table.ts';
import { runPoolScan } from './scan-run.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_TABLE_CONFIG = resolve(here, '../config/pool-table.json');
export const DEFAULT_TABLE_OUT = resolve(here, '../../../apps/web/data/pool-table.json');

const USAGE = `Usage: pool-table [--config <pool-table.json>] [--out <file>] [--no-markets]
`;

export async function main(argv: string[]): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        config: { type: 'string', default: DEFAULT_TABLE_CONFIG },
        out: { type: 'string', default: DEFAULT_TABLE_OUT },
        'no-markets': { type: 'boolean', default: false },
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
  let tableConfig;
  try {
    tableConfig = parsePoolTableConfig(JSON.parse(readFileSync(values.config, 'utf8')));
  } catch (e) {
    process.stderr.write(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  try {
    const riskConfig = loadRiskConfig();
    const net = networkConfig(tableConfig.network, process.env);
    const reader = new RpcSorobanReader(net.rpcUrl, net.passphrase, { retries: 4 });
    const outcomes: ScanOutcome[] = [];
    for (const pool of tableConfig.pools) {
      process.stderr.write(`${pool.label}…\n`);
      try {
        const instance = await reader.getContractInstance(pool.id);
        const hash = instance?.executable === 'wasm' ? instance.wasmHash : null;
        if (hash === null || !tableConfig.poolWasmHashes.includes(hash)) {
          outcomes.push({ pool, error: `code hash ${hash ?? 'none'} is not a known Blend v2 pool hash; not scanned` });
          continue;
        }
        const report = await runPoolScan({
          network: tableConfig.network,
          pool: pool.id,
          config: riskConfig,
          oracleKind: pool.oracleKind,
          markets: !values['no-markets'],
          log: (line) => process.stderr.write(`${line}\n`),
        });
        outcomes.push({ pool, report });
      } catch (e) {
        outcomes.push({ pool, error: e instanceof Error ? e.message : String(e) });
      }
    }
    const previous = existsSync(values.out) ? readPreviousTable(JSON.parse(readFileSync(values.out, 'utf8'))) : null;
    const table = buildPoolTable(outcomes, { network: tableConfig.network, now: new Date(), previous });
    writeFileSync(values.out, `${JSON.stringify(table, null, 2)}\n`);
    for (const r of table.rows) process.stdout.write(`${r.grade ?? '—'}  ${r.label}${r.error ? `  (${r.error})` : ''}\n`);
    process.stderr.write(`Table written to ${values.out}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`pool-table: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    return 3;
  }
}

if (import.meta.main) main(process.argv.slice(2)).then((code) => (process.exitCode = code));
