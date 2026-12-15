import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { main, parseCliArgs } from '../src/cli.ts';
import { DEFAULT_SIM_CONFIG_PATH, SimConfigError, buildContext, parseReportInputs, parseSimConfig } from '../src/config.ts';
import { SIM_REPORT_SCHEMA } from '../src/report.ts';

const base = JSON.parse(readFileSync(DEFAULT_SIM_CONFIG_PATH, 'utf8'));
const reportRaw = JSON.parse(readFileSync(new URL('../../risk-engine/examples/ustry-mainnet-report.json', import.meta.url), 'utf8'));
const cardRaw = JSON.parse(readFileSync(new URL('../../analyzer/examples/ustry-mainnet.json', import.meta.url), 'utf8'));
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

describe('parseSimConfig', () => {
  it('accepts the shipped config', () => {
    const c = parseSimConfig(base);
    expect(c.portfolio).toEqual({ positions: 50, minHealthFactor: 1.05, maxHealthFactor: 2, collateralTokensPerPosition: 1200 });
    expect(c.scenarios.pumpMultiples).toEqual([10, 100]);
  });

  it('accepts any 2-decimal YieldBlox reference price despite float error', () => {
    for (const p of [1.13, 0.29, 1.05, 2.01]) expect(parseSimConfig({ ...clone(base), yieldblox: { ...base.yieldblox, refPriceUsd: p } }).yieldblox.refPriceUsd).toBe(p);
  });

  it.each([
    ['portfolio.positions', (c: any) => (c.portfolio.positions = 1.5)],
    ['portfolio.maxHealthFactor', (c: any) => (c.portfolio.maxHealthFactor = 1)],
    ['portfolio.minHealthFactor', (c: any) => (c.portfolio.minHealthFactor = 0.9)],
    ['scenarios.priceDropsPct', (c: any) => (c.scenarios.priceDropsPct = [])],
    ['scenarios.priceDropsPct', (c: any) => (c.scenarios.priceDropsPct = [5, 100])],
    ['scenarios.staleOracle.hours', (c: any) => (c.scenarios.staleOracle.hours = 24)],
    ['scenarios.liquidityCut.cutPct', (c: any) => (c.scenarios.liquidityCut.cutPct = 0)],
    ['yieldblox.maxAgeSecs', (c: any) => (c.yieldblox.maxAgeSecs = 86_400)],
    ['capBps', (c: any) => (c.yieldblox.capBps = 6000)],
    ['refPriceUsd', (c: any) => (c.yieldblox.refPriceUsd = 1.055)],
    ['inputs.card', (c: any) => (c.inputs.card = '')],
    ['backstop', (c: any) => delete c.backstop],
    ['scenarios.downwardPush.heldRecords must be integers', (c: any) => (c.scenarios.downwardPush.heldRecords = [1.5])],
    ['scenarios.downwardPush.heldRecords', (c: any) => (c.scenarios.downwardPush.heldRecords = [13])],
    ['scenarios.cascade.depthFactor', (c: any) => (c.scenarios.cascade.depthFactor = 0)],
    ['scenarios.auction.ledgerSecs', (c: any) => (c.scenarios.auction.ledgerSecs = 0)],
    ['scenarios.breakerAttack', (c: any) => delete c.scenarios.breakerAttack],
    ['scenarios.interest.days', (c: any) => (c.scenarios.interest.days = [])],
  ])('rejects a bad %s', (msg, mutate) => {
    const c = clone(base);
    mutate(c);
    expect(() => parseSimConfig(c)).toThrow(SimConfigError);
    expect(() => parseSimConfig(c)).toThrow(msg);
  });
});

describe('parseReportInputs', () => {
  it('reads the pool and adapter the risk engine recommended', () => {
    const r = parseReportInputs(reportRaw);
    // Jump risk binds the cap: B_max within the 62,500 USD backstop (risk engine report).
    expect(r.pool).toMatchObject({ cFactor: 0.83, supplyCapTokens: 68_000, poolSizeUsd: 1_000_000, maxUtil: 0.5, oracleDecimals: 14, sourceResolutionSecs: 300 });
    expect(r.pool.adapter).toEqual({ mode: 'Guarded', refPrice: 108_000_000_000_000n, capBps: 200, hardBandBps: 2000, lowBandBps: 1000, windowSecs: 3600n, maxAgeSecs: 900n, maxRefStepBps: 50, minRefIntervalSecs: 3_600n });
    // A report from before D11 reads as the D1 behaviour.
    const old = clone(reportRaw);
    for (const k of ['low_band_bps', 'window_secs', 'max_ref_step_bps']) delete old.recommendations.adapter.rwa.config[k];
    delete old.analysis.prices.sourceResolutionSecs;
    expect(parseReportInputs(old).pool).toMatchObject({ sourceResolutionSecs: 300, adapter: { lowBandBps: 10_000, windowSecs: 0n, maxRefStepBps: 0, minRefIntervalSecs: 3_600n } });
  });

  it('refuses a report without recommendations or with an adapter config the contract would reject', () => {
    const rejected = clone(reportRaw);
    rejected.recommendations = null;
    expect(() => parseReportInputs(rejected)).toThrow('nothing to stress-test');
    const bad = clone(reportRaw);
    bad.recommendations.adapter.rwa.config.max_age_secs = 86_400;
    expect(() => parseReportInputs(bad)).toThrow('adapter accepts');
    const fixed = clone(reportRaw);
    fixed.recommendations.adapter.rwa.config.mode = 'Fixed';
    expect(() => parseReportInputs(fixed)).toThrow('Guarded');
  });

  it.each<[string, (r: any) => void, string]>([
    ['a negative cap_bps', (r) => (r.recommendations.adapter.rwa.config.cap_bps = -100), 'adapter accepts'],
    ['cap_bps beyond u32', (r) => (r.recommendations.adapter.rwa.config.cap_bps = '99999999999999999999'), 'adapter accepts'],
    ['a ref_price beyond i128', (r) => (r.recommendations.adapter.rwa.config.ref_price = (2n ** 127n).toString()), 'adapter accepts'],
    ['decimals 19', (r) => (r.recommendations.rwaReserve.config.decimals = 19), 'decimals'],
    ['max_util 0', (r) => (r.recommendations.debtReserve.max_util.onChain = 0), 'max_util'],
    ['max_util above 1', (r) => (r.recommendations.debtReserve.max_util.onChain = 10_000_001), 'max_util'],
    ['supply_cap 0', (r) => (r.recommendations.rwaReserve.config.supply_cap = '0'), 'supply_cap'],
    ['c_factor above 1', (r) => (r.recommendations.rwaReserve.config.c_factor = 10_000_001), 'c_factor'],
    ['a fractional ref_price', (r) => (r.recommendations.adapter.rwa.config.ref_price = 1.5), 'integer'],
    ['no maxBorrowUsd', (r) => delete r.analysis.bounds.maxBorrowUsd, 'maxBorrowUsd'],
  ])('refuses %s', (_, mutate, msg) => {
    const r = clone(reportRaw);
    mutate(r);
    expect(() => parseReportInputs(r)).toThrow(SimConfigError);
    expect(() => parseReportInputs(r)).toThrow(msg);
  });
});

describe('buildContext', () => {
  it('refuses a portfolio larger than the supply cap or the lendable USDC', () => {
    const big = parseSimConfig({ ...clone(base), portfolio: { ...base.portfolio, collateralTokensPerPosition: 6000 } });
    expect(() => buildContext(big, cardRaw, reportRaw)).toThrow('supply cap');
    const r = clone(reportRaw);
    r.assumptions.targetPoolSizeUsd = 50_000;
    expect(() => buildContext(parseSimConfig(base), cardRaw, r)).toThrow('max_util');
  });

  it('prices a pump through the cheapest venue', () => {
    const { context } = buildContext(parseSimConfig(base), cardRaw, reportRaw);
    const c10 = context.pushCostUsd(10)!;
    expect(c10).toBeGreaterThanOrEqual(0);
    expect(context.pushCostUsd(100)!).toBeGreaterThanOrEqual(c10);
    const d10 = context.pushDownCostUsd(0.9)!;
    expect(d10).toBeGreaterThanOrEqual(0);
    expect(context.pushDownCostUsd(0.5)!).toBeGreaterThanOrEqual(d10);
  });
});

describe('cli', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aegis-sim-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const quiet = () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  };

  it('prints help, and the report to stdout without --out', () => {
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((c) => ((out += String(c)), true));
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(main(['--help'])).toBe(0);
    expect(out).toContain('Usage: simulate');
    out = '';
    expect(main([])).toBe(0);
    const r = JSON.parse(out);
    expect(r.scenarios.map((s: { id: string }) => s.id)).toContain('yieldblox');
    vi.restoreAllMocks();
  });

  it('parses arguments', () => {
    expect(parseCliArgs(['--help'])).toBeNull();
    expect(parseCliArgs([])).toEqual({ configPath: DEFAULT_SIM_CONFIG_PATH, out: undefined, extended: false, backtest: false });
    expect(() => parseCliArgs(['--nope'])).toThrow(SimConfigError);
  });

  it('writes the report and exits 0; exits 2 on a bad config', () => {
    quiet();
    const out = join(dir, 'report.json');
    expect(main(['--out', out], new Date('2026-12-04T00:00:00Z'))).toBe(0);
    const r = JSON.parse(readFileSync(out, 'utf8'));
    expect(r.schema).toBe(SIM_REPORT_SCHEMA);
    expect(r.generatedAt).toBe('2026-12-04T00:00:00.000Z');
    expect(r.scenarios).toHaveLength(23);

    const badPath = join(dir, 'bad.json');
    writeFileSync(badPath, JSON.stringify({ ...base, portfolio: { ...base.portfolio, positions: 0 } }));
    expect(main(['--config', badPath])).toBe(2);
    expect(main(['--config', join(dir, 'missing.json')])).toBe(2);
    // Card and report paths are relative to the config file: a copy elsewhere cannot find them.
    writeFileSync(badPath, JSON.stringify(base));
    expect(main(['--config', badPath])).toBe(2);
    vi.restoreAllMocks();
  });
});

describe('config snapshot in the report', () => {
  it('records the sim config bytes and the risk config used, and a different risk config changes the hash and the ladder', async () => {
    const { loadInputs, riskConfigSha256 } = await import('../src/config.ts');
    const { runAll } = await import('../src/report.ts');
    const { loadRiskConfig } = await import('@aegisfi/risk-engine');
    const a = loadInputs();
    const ra = runAll(a, new Date(0));
    expect(ra.inputs.snapshot.simConfigSha256).toBe(createHash('sha256').update(readFileSync(DEFAULT_SIM_CONFIG_PATH)).digest('hex'));
    expect(ra.inputs.snapshot.riskConfigSha256).toBe(riskConfigSha256(loadRiskConfig()));
    expect(ra.inputs.snapshot.riskNumerics).toEqual({ ammPriceStep: a.riskConfig.numerics.ammPriceStep, ammMaxMove: a.riskConfig.numerics.ammMaxMove });

    const other = clone(loadRiskConfig());
    other.numerics.ammPriceStep = other.numerics.ammPriceStep * 2;
    const b = loadInputs(DEFAULT_SIM_CONFIG_PATH, other);
    const rb = runAll(b, new Date(0));
    expect(rb.inputs.snapshot.riskConfigSha256).not.toBe(ra.inputs.snapshot.riskConfigSha256);
    expect(rb.inputs.snapshot.riskNumerics.ammPriceStep).toBe(other.numerics.ammPriceStep);
    expect(b.context.ladder).not.toEqual(a.context.ladder);
  });
});
