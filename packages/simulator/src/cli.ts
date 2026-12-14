#!/usr/bin/env node
/**
 * AegisFi stress-test simulator CLI.
 *
 *   node --conditions=aegisfi-source src/cli.ts [--config config/sim-config.json] [--out report.json] [--extended | --backtest]
 *
 * JSON goes to stdout (or --out); a short human summary goes to stderr.
 * Exit codes: 0 report written, 2 bad input, 1 other errors.
 */
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { CardError } from '@aegisfi/risk-engine';
import { DEFAULT_SIM_CONFIG_PATH, SimConfigError, loadInputs } from './config.ts';
import { backtestSummary, loadHistory, paramsFrom, runBacktest } from './backtest.ts';
import { extendedSummary, runExtended } from './extended.ts';
import { runAll, summary } from './report.ts';

export const USAGE = `Usage: simulate [--config <sim-config.json>] [--out <file>] [--extended | --backtest]

  --config <file>   simulator config (default: config/sim-config.json); its
                    card and riskReport paths are relative to the config file
  --out <file>      write JSON to a file instead of stdout
  --extended        run the extended suite (multi-asset, gradual manipulation, ...)
  --backtest        replay the risk parameters against real daily history (data/ustry-usdc-daily.json)
                    instead of the main report; its JSON has no timestamp, so
                    the same inputs give the same bytes
`;

export interface CliRequest {
  configPath: string;
  out: string | undefined;
  extended: boolean;
  backtest: boolean;
}

export function parseCliArgs(argv: string[]): CliRequest | null {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: { config: { type: 'string' }, out: { type: 'string' }, extended: { type: 'boolean' }, backtest: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }, strict: true }));
  } catch (e) {
    throw new SimConfigError(e instanceof Error ? e.message : String(e));
  }
  if (values.help) return null;
  return { configPath: values.config ?? DEFAULT_SIM_CONFIG_PATH, out: values.out, extended: values.extended ?? false, backtest: values.backtest ?? false };
}

export function main(argv: string[], now?: Date): number {
  try {
    const req = parseCliArgs(argv);
    if (!req) {
      process.stdout.write(USAGE);
      return 0;
    }
    const loaded = loadInputs(req.configPath);
    if (req.backtest && req.extended) throw new SimConfigError('--extended and --backtest are separate reports: pick one');
    const report = req.backtest ? runBacktest(loadHistory(), paramsFrom(loaded)) : req.extended ? runExtended(loaded) : runAll(loaded, now);
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (req.out) {
      writeFileSync(req.out, json);
      process.stderr.write(`Report written to ${req.out}\n`);
    } else {
      process.stdout.write(json);
    }
    process.stderr.write(req.backtest ? backtestSummary(report as ReturnType<typeof runBacktest>) : req.extended ? extendedSummary(report as ReturnType<typeof runExtended>) : summary(report as ReturnType<typeof runAll>));
    return 0;
  } catch (e) {
    if (e instanceof SimConfigError || e instanceof CardError) {
      process.stderr.write(`Error: ${e.message}\n\n${USAGE}`);
      return 2;
    }
    process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
