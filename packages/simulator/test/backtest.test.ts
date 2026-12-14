import { describe, expect, it } from 'vitest';
import { writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BacktestError, DEFAULT_BACKTEST_PARAMS, DEFAULT_HISTORY_PATH, loadHistory, paramsFrom, parseHistory, runBacktest, type BacktestParams, type History } from '../src/backtest.ts';
import { loadInputs } from '../src/config.ts';
import { main } from '../src/cli.ts';

const base: BacktestParams = { z: 2.6, dailyFloor: 0.002, reportSigma: 0.0063, cFactor: 0.83, capBps: 300, hardBandBps: 1_500, lowBandBps: 1_000, ...DEFAULT_BACKTEST_PARAMS };
const series = (closes: number[]): History => ({ source: 't', base: 'A:x', counter: 'B:y', candles: closes.map((c, i) => ({ day: 20_000 + i, open: c, high: c, low: c, close: c, trades: 1 })) });
const flat = (n: number, v = 1) => Array<number>(n).fill(v);

describe('backtest on the committed history', () => {
  const h = loadHistory();
  const inputs = loadInputs();
  const params = paramsFrom(inputs);
  const r = runBacktest(h, params);

  it('reads real, gap-free daily candles', () => {
    expect(h.candles.length).toBeGreaterThan(300);
    expect(h.base.startsWith('USTRY:')).toBe(true);
    expect(r.history.days).toBe(h.candles.length);
  });

  it('takes its parameters from the risk report, the adapter config and the risk config', () => {
    expect(params.cFactor).toBe(inputs.context.pool.cFactor);
    expect(params.capBps).toBe(inputs.context.pool.adapter.capBps);
    expect(params.z).toBeGreaterThan(2);
    expect(params.dailyFloor).toBe(0.002);
  });

  it('the risk report\'s haircut covers every window of the real history', () => {
    for (const row of r.haircut) {
      expect(row.staticBreaches).toBe(0);
      expect(row.staticHaircut).toBeGreaterThan(row.worstLoss);
    }
  });

  it('c_factor leaves more room than the worst realized loss at every horizon', () => {
    for (const row of r.haircut) expect(1 - params.cFactor).toBeGreaterThan(row.worstLoss);
  });

  it('no honest day trips the confirmation window, the hard band or the cap at the tested ref ages', () => {
    for (const d of r.drift) {
      expect(d.daysAboveCap).toBe(0);
      expect(d.daysAboveLowBand).toBe(0);
      expect(d.daysAboveHardBand).toBe(0);
    }
  });

  it('is deterministic', () => {
    expect(JSON.stringify(runBacktest(loadHistory(), paramsFrom(loadInputs())))).toBe(JSON.stringify(r));
  });
});

describe('backtest mechanics', () => {
  it('counts a drop the haircut did not cover as a breach, using only earlier data', () => {
    const closes = [...flat(60), 0.8, ...flat(10, 0.8)];
    const r = runBacktest(series(closes), { ...base, horizonsDays: [1], refAgesDays: [1] });
    expect(r.haircut[0]!.breaches).toBe(1);
    expect(r.haircut[0]!.worstLoss).toBeCloseTo(0.2, 6);
  });

  it('uses the floor when the sample is flat, so a tiny loss is still covered', () => {
    const r = runBacktest(series(flat(80)), { ...base, horizonsDays: [1], refAgesDays: [1] });
    expect(r.haircut[0]!.breaches).toBe(0);
    expect(r.haircut[0]!.meanHaircut).toBeCloseTo(base.z * base.dailyFloor, 4);
    expect(r.haircut[0]!.marginVsWorst).toBeNull();
  });

  it('measures drift against a reference N days old and counts days above the cap', () => {
    const closes = Array.from({ length: 100 }, (_, i) => 1 + i * 0.001); // +0.1%/day
    const r = runBacktest(series(closes), { ...base, horizonsDays: [1], refAgesDays: [10, 50] });
    expect(r.drift[0]!.maxUpPct).toBeCloseTo(0.99, 1);
    expect(r.drift[0]!.daysAboveCap).toBe(0);
    expect(r.drift[1]!.daysAboveCap).toBeGreaterThan(0); // 5% > 3% cap
    expect(r.maxRefAgeUnderCapDays).toBeGreaterThan(20);
    expect(r.maxRefAgeUnderCapDays).toBeLessThan(40);
  });

  it('rejects history with a missing day, too few candles or bad prices', () => {
    const ok = JSON.parse(readFileSync(DEFAULT_HISTORY_PATH, 'utf8'));
    expect(() => parseHistory({ ...ok, schema: 'x' })).toThrow(BacktestError);
    expect(() => parseHistory({ ...ok, candles: ok.candles.slice(0, 10) })).toThrow(/at least 60/);
    const gap = ok.candles.filter((_: unknown, i: number) => i !== 100);
    expect(() => parseHistory({ ...ok, candles: gap })).toThrow(/missing/);
    const bad = structuredClone(ok);
    bad.candles[5].close = 0;
    expect(() => parseHistory(bad)).toThrow(/bad prices/);
  });
});

describe('backtest CLI', () => {
  it('writes the same bytes twice and refuses --extended together with --backtest', () => {
    const d = mkdtempSync(join(tmpdir(), 'bt-'));
    const a = join(d, 'a.json');
    const b = join(d, 'b.json');
    expect(main(['--backtest', '--out', a])).toBe(0);
    expect(main(['--backtest', '--out', b])).toBe(0);
    expect(readFileSync(a, 'utf8')).toBe(readFileSync(b, 'utf8'));
    expect(JSON.parse(readFileSync(a, 'utf8')).schema).toBe('aegisfi.backtest');
    expect(main(['--backtest', '--extended', '--out', join(d, 'c.json')])).toBe(2);
    writeFileSync(join(d, 'unused'), '');
  });
});
