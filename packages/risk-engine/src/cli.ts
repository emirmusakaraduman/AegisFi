#!/usr/bin/env node
/**
 * AegisFi risk engine CLI: risk card JSON in, recommendation report JSON out.
 *
 *   node --conditions=aegisfi-source src/cli.ts --card ustry.json \
 *     --liquidation-days 1 --pool-size-usd 1000000 --uses-adapter true
 *
 * JSON goes to stdout (or --out); a short human summary goes to stderr.
 * Exit codes: 0 report written (any verdict), 2 bad input, 1 other errors.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { InputError, type PlannedSetup } from '@aegisfi/analyzer';
import { CardError, parseRiskCard } from './card.ts';
import { ConfigError, DEFAULT_CONFIG_PATH, loadRiskConfig } from './config.ts';
import { recommend } from './recommend.ts';
import type { RiskAssumptions, RiskReport } from './report.ts';
import { fmtNum, fmtPct, fmtPrice, fmtUsd } from './units.ts';

export const USAGE = `Usage: recommend --card <risk-card.json> --liquidation-days <days> --pool-size-usd <usd> [options]

  --card <file>                    analyzer risk card (schema 1.1+)
  --liquidation-days <days>        time a liquidation may take (T in h_vol)
  --pool-size-usd <usd>            USDC the lenders are expected to supply
  --uses-adapter true|false        overrides the card's planned setup
  --liquidator-auth-planned true|false
  --contract-reviewed true|false
  --reference-nav <usd>            issuer NAV used as ref_price
  --backstop-usd <usd>             pool backstop; needed when the issuer can freeze or claw back
  --daily-volatility <fraction>    use instead of the card's estimate (0.01 = 1%)
  --config <file>                  coefficients (default: config/risk-config.json)
  --out <file>                     write JSON to a file instead of stdout
`;

const OPTIONS = {
  card: { type: 'string' },
  'liquidation-days': { type: 'string' },
  'pool-size-usd': { type: 'string' },
  'uses-adapter': { type: 'string' },
  'liquidator-auth-planned': { type: 'string' },
  'contract-reviewed': { type: 'string' },
  'reference-nav': { type: 'string' },
  'backstop-usd': { type: 'string' },
  'daily-volatility': { type: 'string' },
  config: { type: 'string' },
  out: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

function parseBool(name: string, v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new InputError(`--${name} must be true or false`);
}

const MAX_INPUT = 1e15;

function parseNum(name: string, v: string | undefined, required: true): number;
function parseNum(name: string, v: string | undefined, required: false): number | undefined;
function parseNum(name: string, v: string | undefined, required: boolean): number | undefined {
  if (v === undefined) {
    if (required) throw new InputError(`--${name} is required`);
    return undefined;
  }
  // Plain decimals only: Number() would also take 0x10, 1e3 and ' 5 '.
  const n = /^\d+(\.\d+)?$/.test(v) ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0 || n > MAX_INPUT) throw new InputError(`--${name} must be a positive number in plain digits (at most ${MAX_INPUT.toExponential(0)})`);
  return n;
}

export interface CliRequest {
  cardPath: string;
  configPath: string;
  out: string | undefined;
  assumptions: RiskAssumptions;
}

/** Parse argv into a request, or null for --help. Throws InputError on bad input. */
export function parseCliArgs(argv: string[]): CliRequest | null {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: OPTIONS, strict: true }));
  } catch (e) {
    throw new InputError(e instanceof Error ? e.message : String(e));
  }
  if (values.help) return null;
  if (!values.card) throw new InputError('--card is required');
  const setup: Partial<PlannedSetup> = {};
  const usesAdapter = parseBool('uses-adapter', values['uses-adapter']);
  const liqAuth = parseBool('liquidator-auth-planned', values['liquidator-auth-planned']);
  const reviewed = parseBool('contract-reviewed', values['contract-reviewed']);
  const nav = parseNum('reference-nav', values['reference-nav'], false);
  if (usesAdapter !== undefined) setup.usesAegisAdapter = usesAdapter;
  if (liqAuth !== undefined) setup.liquidatorAuthorizationPlanned = liqAuth;
  if (reviewed !== undefined) setup.customContractReviewed = reviewed;
  if (nav !== undefined) setup.referenceNavUsd = nav;
  const vol = parseNum('daily-volatility', values['daily-volatility'], false);
  const backstopRaw = values['backstop-usd'];
  let backstop: number | undefined;
  if (backstopRaw !== undefined) {
    backstop = /^\d+(\.\d+)?$/.test(backstopRaw) ? Number(backstopRaw) : NaN;
    if (!Number.isFinite(backstop) || backstop > MAX_INPUT) throw new InputError('--backstop-usd must be a non-negative plain number');
  }
  return {
    cardPath: values.card,
    configPath: values.config ?? DEFAULT_CONFIG_PATH,
    out: values.out,
    assumptions: {
      liquidationDays: parseNum('liquidation-days', values['liquidation-days'], true),
      targetPoolSizeUsd: parseNum('pool-size-usd', values['pool-size-usd'], true),
      plannedSetup: setup,
      ...(vol !== undefined ? { dailyVolatility: vol } : {}),
      ...(backstop !== undefined ? { backstopUsd: backstop } : {}),
    },
  };
}

export function runRequest(req: CliRequest, now?: Date): RiskReport {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(req.cardPath, 'utf8'));
  } catch (e) {
    throw new InputError(`Cannot read risk card ${req.cardPath}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const card = parseRiskCard(raw);
  const config = loadRiskConfig(req.configPath);
  return recommend(card, req.assumptions, { config, configSource: req.configPath, now });
}

export function summary(r: RiskReport): string {
  const lines = [`Verdict   ${r.verdict.status}: ${r.verdict.summary}`];
  const rec = r.recommendations;
  const a = r.analysis;
  if (rec && a) {
    const h = a.haircuts;
    lines.push(
      `Price     ref ${fmtPrice(a.prices.refPriceUsd)} (${a.prices.refSource}), cap ${fmtPrice(a.prices.capPriceUsd)}, hard band ${fmtPrice(a.prices.hardBandPriceUsd)}`,
      `Haircuts  h_vol ${fmtPct(h.hVol.value)} (z ${fmtNum(h.hVol.zScore, 3)} × σ ${fmtPct(h.hVol.dailyVolatility, 3)}/day, ${h.hVol.volatilitySource}), h_liq ${fmtPct(h.hLiq.value)}, h_iss ${fmtPct(h.hIss.value, 0)}`,
      'Blend',
      `  c_factor        ${fmtNum(rec.rwaReserve.c_factor.value, 2)}  (${rec.rwaReserve.c_factor.onChain})`,
      `  l_factor        0`,
      `  supply_cap      ${fmtNum(rec.rwaReserve.supply_cap.value)} ${r.token.symbol ?? ''}  (${rec.rwaReserve.supply_cap.onChain}), binding: ${a.supplyCap.binding}`,
      `  max_util (USDC) ${fmtNum(rec.debtReserve.max_util.value, 2)}, util ${fmtNum(rec.debtReserve.util.value, 2)}`,
      `  min_collateral  ${fmtUsd(rec.pool.min_collateral.value)}  (${rec.pool.min_collateral.onChain})`,
      'Adapter',
      `  ref_price       ${rec.adapter.rwa.config.ref_price}  cap_bps ${rec.adapter.rwa.config.cap_bps}  hard_band_bps ${rec.adapter.rwa.config.hard_band_bps}  max_age_secs ${rec.adapter.rwa.config.max_age_secs}`,
      `  low_band_bps    ${rec.adapter.rwa.config.low_band_bps}  window_secs ${rec.adapter.rwa.config.window_secs}  max_ref_step_bps ${rec.adapter.rwa.config.max_ref_step_bps}`,
      `  USDC            Fixed ${rec.adapter.debt.config.ref_price}`,
      `Bound     B_max ${fmtUsd(a.bounds.maxBorrowUsd)} (${fmtPct(a.bounds.maxBorrowShareOfPool, 1)} of the pool)`,
    );
    if (a.bounds.jumpRisk) {
      lines.push(`Jump      freeze/clawback: backstop ${fmtUsd(a.bounds.jumpRisk.backstopUsd)} covers ${fmtPct(a.bounds.jumpRisk.coverage, 0)} of B_max`);
    }
    const m = a.manipulation;
    lines.push(`Manip.    to cap: cheapest ${m.toCap.cheapest?.venue ?? 'n/a'} ${fmtUsd(m.toCap.cheapest?.grossUsd ?? 0)} gross; gain ${fmtUsd(m.toCap.gainUsd)}; rule ${m.toCap.ruleHolds ? 'holds' : 'FAILS'}`);
    for (const w of m.withoutAdapter) {
      lines.push(`          no adapter ${w.multiple}x: cost ${fmtUsd(Math.max(0, w.cheapest?.netUsd ?? 0))} net vs gain ${fmtUsd(w.gainUsd)}: rule ${w.ruleHolds ? 'holds' : 'FAILS'}`);
    }
  }
  for (const reason of r.verdict.reasons) lines.push(`  - ${reason}`);
  return `${lines.join('\n')}\n`;
}

export function main(argv: string[]): number {
  try {
    const req = parseCliArgs(argv);
    if (!req) {
      process.stdout.write(USAGE);
      return 0;
    }
    const report = runRequest(req);
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (req.out) {
      writeFileSync(req.out, json);
      process.stderr.write(`Report written to ${req.out}\n`);
    } else {
      process.stdout.write(json);
    }
    process.stderr.write(summary(report));
    return 0;
  } catch (e) {
    if (e instanceof InputError || e instanceof CardError || e instanceof ConfigError) {
      process.stderr.write(`Error: ${e.message}\n\n${USAGE}`);
      return 2;
    }
    process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
