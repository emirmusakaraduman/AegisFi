/**
 * Backtest of the risk parameters against real market history.
 *
 * Two questions, both answered from candles the model never saw when it was set:
 *
 * 1. Volatility haircut. Walking forward, would `h_vol = z × σ × √T`, with σ
 *    estimated only from the days before, have covered the loss over the next
 *    T days? (Coverage, breaches, how much margin the haircut carried.)
 * 2. Reference price and bands. How far does an honest price drift from a
 *    reference set N days earlier? That decides how often the ref price must be
 *    refreshed before the cap price (ref × (1 + cap)) starts clipping honest
 *    prices, and whether the confirmation window or the hard band would have
 *    fired on honest history (false alarms).
 *
 * Pure and deterministic: no clock, no network. The history is a committed
 * fixture (`data/ustry-usdc-daily.json`); refresh it with the command in
 * docs/BACKTEST.md. A calm sample cannot validate the tail: the report says so
 * instead of claiming it.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRiskConfig } from '@aegisfi/risk-engine';
import type { LoadedInputs } from './config.ts';
import { round2, round4 } from './scenarios.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_HISTORY_PATH = resolve(here, '../data/ustry-usdc-daily.json');

export interface Candle {
  day: number;
  open: number;
  high: number;
  low: number;
  close: number;
  trades: number;
}

export interface History {
  source: string;
  base: string;
  counter: string;
  candles: Candle[];
}

export class BacktestError extends Error {}

export function parseHistory(raw: unknown): History {
  const o = raw as Record<string, unknown> | null;
  if (!o || o['schema'] !== 'aegisfi.market-history' || !Array.isArray(o['candles'])) throw new BacktestError('not an aegisfi.market-history file');
  const candles = (o['candles'] as Candle[]).map((c, i) => {
    for (const k of ['day', 'open', 'high', 'low', 'close', 'trades'] as const) if (!Number.isFinite(c[k])) throw new BacktestError(`candle ${i}: ${k} is not a number`);
    if (!(c.close > 0 && c.low > 0 && c.high >= c.low)) throw new BacktestError(`candle ${i}: bad prices`);
    return c;
  });
  if (candles.length < 60) throw new BacktestError('need at least 60 candles');
  for (let i = 1; i < candles.length; i++) if (candles[i]!.day !== candles[i - 1]!.day + 1) throw new BacktestError(`candle ${i}: a day is missing or out of order`);
  return { source: String(o['source']), base: String(o['base']), counter: String(o['counter']), candles };
}

export function loadHistory(path = DEFAULT_HISTORY_PATH): History {
  return parseHistory(JSON.parse(readFileSync(path, 'utf8')));
}

export interface BacktestParams {
  /** z of the haircut (the risk report's fat-tail z). */
  z: number;
  /** Lowest σ the engine will use (risk-config dailyFloor for the class). */
  dailyFloor: number;
  /** Days of history σ is estimated from. */
  sigmaWindowDays: number;
  /** Liquidation horizons T (days) to test. */
  horizonsDays: number[];
  /** The risk report's own σ and the c_factor it recommended, for a static check. */
  reportSigma: number;
  cFactor: number;
  capBps: number;
  hardBandBps: number;
  lowBandBps: number;
  /** Ref-age horizons (days) to measure honest drift over. */
  refAgesDays: number[];
}

export const DEFAULT_BACKTEST_PARAMS = {
  sigmaWindowDays: 30,
  horizonsDays: [1, 3, 7],
  refAgesDays: [1, 7, 14, 30, 60, 90],
};

export interface HaircutRow {
  horizonDays: number;
  /** Forward windows tested. */
  windows: number;
  /** Windows whose realized loss exceeded the haircut. */
  breaches: number;
  breachRate: number;
  meanHaircut: number;
  /** Worst realized loss over the horizon, close to lowest later close. */
  worstLoss: number;
  /** Haircut divided by the worst loss: > 1 means room to spare in the sample. */
  marginVsWorst: number | null;
  /** The same check with the risk report's fixed σ. */
  staticHaircut: number;
  staticBreaches: number;
}

export interface DriftRow {
  ageDays: number;
  windows: number;
  maxUpPct: number;
  maxDownPct: number;
  /** Honest prices above the cap price (ref × (1 + cap)) that the cap would have clipped. */
  daysAboveCap: number;
  daysAboveLowBand: number;
  daysAboveHardBand: number;
}

export interface BacktestReport {
  schema: 'aegisfi.backtest';
  schemaVersion: '1.0.0';
  history: { source: string; base: string; counter: string; days: number; firstDay: number; lastDay: number; firstClose: number; lastClose: number; trades: number };
  params: BacktestParams;
  haircut: HaircutRow[];
  drift: DriftRow[];
  /** Largest ref age (days, searched up to the history length) at which no honest day exceeded the cap price. */
  maxRefAgeUnderCapDays: number | null;
  /** Worst one-day move either way and the 1-day deviation the confirmation window sees. */
  worstDailyMovePct: number;
  /** Excess kurtosis of the daily log returns (the engine widens z above 0). */
  excessKurtosis: number;
  verdict: string[];
}

function stdev(xs: number[]): number {
  const m = xs.reduce((s, x) => s + x, 0) / xs.length;
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

function excessKurtosis(xs: number[]): number {
  const m = xs.reduce((s, x) => s + x, 0) / xs.length;
  const v = xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length;
  return v === 0 ? 0 : xs.reduce((s, x) => s + (x - m) ** 4, 0) / xs.length / (v * v) - 3;
}

/**
 * The backtest's parameters from the same inputs the stress tests use: z, σ and
 * the c_factor of the risk report, the adapter's bands, and the engine's σ floor
 * for a tokenized treasury (the class of the sample asset).
 */
export function paramsFrom(inputs: LoadedInputs, assetClass = 'tokenized_treasury'): BacktestParams {
  const rep = JSON.parse(readFileSync(inputs.reportPath, 'utf8')) as { analysis?: { haircuts?: { hVol?: { zScore?: number; dailyVolatility?: number } } } };
  const hv = rep.analysis?.haircuts?.hVol;
  if (!hv || !(hv.zScore! > 0) || !(hv.dailyVolatility! > 0)) throw new BacktestError('the risk report has no analysis.haircuts.hVol.zScore / dailyVolatility');
  const floor = inputs.riskConfig.volatility.dailyFloor[assetClass as keyof ReturnType<typeof loadRiskConfig>['volatility']['dailyFloor']];
  if (!(floor > 0)) throw new BacktestError(`no volatility floor for the asset class ${assetClass}`);
  const a = inputs.context.pool.adapter;
  return { z: hv.zScore!, dailyFloor: floor, reportSigma: hv.dailyVolatility!, cFactor: inputs.context.pool.cFactor, capBps: a.capBps, hardBandBps: a.hardBandBps, lowBandBps: a.lowBandBps, ...DEFAULT_BACKTEST_PARAMS };
}

export function runBacktest(h: History, p: BacktestParams): BacktestReport {
  const c = h.candles.map((x) => x.close);
  const logRet = c.slice(1).map((x, i) => Math.log(x / c[i]!));
  if (!(p.sigmaWindowDays >= 5 && p.sigmaWindowDays < c.length - 10)) throw new BacktestError('sigmaWindowDays out of range');

  const haircut: HaircutRow[] = p.horizonsDays.map((T) => {
    let windows = 0;
    let breaches = 0;
    let sumH = 0;
    let worst = 0;
    let staticBreaches = 0;
    const staticH = p.z * Math.max(p.reportSigma, p.dailyFloor) * Math.sqrt(T);
    for (let t = p.sigmaWindowDays; t + T < c.length; t++) {
      // σ from the returns that ended on day t: nothing from the future.
      const sigma = Math.max(stdev(logRet.slice(t - p.sigmaWindowDays, t)), p.dailyFloor);
      const hv = p.z * sigma * Math.sqrt(T);
      const lowest = Math.min(...c.slice(t + 1, t + T + 1));
      const loss = Math.max(0, 1 - lowest / c[t]!);
      windows++;
      sumH += hv;
      if (loss > hv) breaches++;
      if (loss > staticH) staticBreaches++;
      worst = Math.max(worst, loss);
    }
    return {
      horizonDays: T,
      windows,
      breaches,
      breachRate: round4(breaches / windows),
      meanHaircut: round4(sumH / windows),
      worstLoss: round4(worst),
      marginVsWorst: worst > 0 ? round2(sumH / windows / worst) : null,
      staticHaircut: round4(staticH),
      staticBreaches,
    };
  });

  const drift: DriftRow[] = p.refAgesDays.map((n) => {
    let up = 0;
    let down = 0;
    let aboveCap = 0;
    let aboveLow = 0;
    let aboveHard = 0;
    let windows = 0;
    for (let t = n; t < c.length; t++) {
      const dev = (c[t]! / c[t - n]! - 1) * 10_000;
      windows++;
      up = Math.max(up, dev);
      down = Math.min(down, dev);
      if (dev > p.capBps) aboveCap++;
      if (dev > p.lowBandBps) aboveLow++;
      if (dev > p.hardBandBps) aboveHard++;
    }
    return { ageDays: n, windows, maxUpPct: round2(up / 100), maxDownPct: round2(down / 100), daysAboveCap: aboveCap, daysAboveLowBand: aboveLow, daysAboveHardBand: aboveHard };
  });

  let maxAge: number | null = null;
  for (let n = 1; n < c.length; n++) {
    let ok = true;
    for (let t = n; t < c.length && ok; t++) if ((c[t]! / c[t - n]! - 1) * 10_000 > p.capBps) ok = false;
    if (!ok) break;
    maxAge = n;
  }

  const worstMove = Math.max(...logRet.map((x) => Math.abs(Math.exp(x) - 1)));
  const k = excessKurtosis(logRet);
  const verdict: string[] = [];
  const hc = haircut.find((r) => r.horizonDays === 1) ?? haircut[0]!;
  verdict.push(`Rolling haircut (σ from the previous ${p.sigmaWindowDays} days only): ${hc.breaches} breaches in ${hc.windows} one-day windows (${round2(hc.breachRate * 100)}%).${hc.breaches > 0 ? ' A short window underestimates σ after a quiet spell, which is why the engine uses the upper confidence bound and a fat-tail z.' : ''}`);
  verdict.push(`The risk report's own haircut (fixed σ ${round2(p.reportSigma * 100)}%/day, z ${round2(p.z)}) was ${round2(hc.staticHaircut * 100)}% for one day: ${hc.staticBreaches} breaches against a worst realized loss of ${round2(hc.worstLoss * 100)}%.`);
  verdict.push(`c_factor ${p.cFactor} leaves ${round2((1 - p.cFactor) * 100)}% for all haircuts together.`);
  verdict.push(drift.every((d) => d.daysAboveHardBand === 0) ? 'No honest day would have tripped the hard band, at any tested ref age.' : 'Some honest days would have tripped the hard band: widen it or refresh the ref price more often.');
  verdict.push(maxAge === null ? 'Even a 1-day-old ref would have been clipped by the cap on some honest day.' : maxAge >= c.length - 1 ? 'The honest price never exceeded the cap price over the whole history, whatever the ref age.' : `A ref older than ${maxAge} days would have clipped an honest price at the cap.`);
  verdict.push('A calm sample cannot validate the tail: it shows the parameters are not too tight, not that they are enough in a crisis (see the stress scenarios).');

  return {
    schema: 'aegisfi.backtest',
    schemaVersion: '1.0.0',
    history: { source: h.source, base: h.base, counter: h.counter, days: c.length, firstDay: h.candles[0]!.day, lastDay: h.candles.at(-1)!.day, firstClose: c[0]!, lastClose: c.at(-1)!, trades: h.candles.reduce((s, x) => s + x.trades, 0) },
    params: p,
    haircut,
    drift,
    maxRefAgeUnderCapDays: maxAge,
    worstDailyMovePct: round2(worstMove * 100),
    excessKurtosis: round2(k),
    verdict,
  };
}

export function backtestSummary(r: BacktestReport): string {
  const l: string[] = [`Backtest on ${r.history.days} daily candles (${r.history.base.split(':')[0]}/${r.history.counter.split(':')[0]})`];
  for (const h of r.haircut) l.push(`  T=${h.horizonDays}d  windows ${h.windows}  breaches ${h.breaches}  mean haircut ${round2(h.meanHaircut * 100)}%  worst loss ${round2(h.worstLoss * 100)}%  static ${round2(h.staticHaircut * 100)}% (${h.staticBreaches} breaches)`);
  for (const d of r.drift) l.push(`  ref age ${String(d.ageDays).padStart(3)}d  up ${d.maxUpPct}%  down ${d.maxDownPct}%  above cap ${d.daysAboveCap}  low band ${d.daysAboveLowBand}  hard band ${d.daysAboveHardBand}`);
  for (const v of r.verdict) l.push(`  - ${v}`);
  return `${l.join('\n')}\n`;
}
