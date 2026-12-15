import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseRiskCard } from '../src/card.ts';
import { ConfigError, loadRiskConfig, parseRiskConfig, type RiskConfig } from '../src/config.ts';
import { recommend } from '../src/recommend.ts';
import type { RiskAssumptions } from '../src/report.ts';
import { fatTailZ, lnGamma, normalCdf, studentTCdf, studentTQuantile } from '../src/tails.ts';
import { adapterConfigErrors, reserveConfigErrors } from '../src/validate.ts';
import { makeCard, type CardOptions } from './fixtures.ts';

const CONFIG = loadRiskConfig();
// A backstop large enough that the jump-risk cap only binds where a test lowers it.
const BASE: RiskAssumptions = { liquidationDays: 1, targetPoolSizeUsd: 1_000_000, backstopUsd: 10_000_000 };
/** The token class without the NAV requirement, so the oracle can be the reference. */
const NO_NAV_RULE: RiskConfig = { ...CONFIG, prices: { ...CONFIG.prices, navRequiredClasses: [] } };
const run = (o: CardOptions = {}, a: Partial<RiskAssumptions> = {}, config: RiskConfig = CONFIG) =>
  recommend(makeCard(o), { ...BASE, ...a }, { config, now: new Date('2026-12-04T12:00:00Z') });
const codes = (r: ReturnType<typeof run>) => r.findings.map((f) => f.code);

describe('config', () => {
  it('loads the default file and validates cross-field rules', () => {
    expect(CONFIG.haircuts).toMatchObject({ issuerFreeze: 0.05, issuerClawback: 0.1 });
    const raw = JSON.parse(readFileSync(new URL('../config/risk-config.json', import.meta.url), 'utf8'));
    expect(() => parseRiskConfig({ ...raw, adapter: { ...raw.adapter, minHardBandBps: 500 } })).toThrow(/cap ≤ hard band/);
    expect(() => parseRiskConfig({ ...raw, adapter: { ...raw.adapter, maxMaxAgeSecs: 86_400 } })).toThrow(ConfigError);
    expect(() => parseRiskConfig({ ...raw, haircuts: { ...raw.haircuts, zScore: 'x' } })).toThrow(/haircuts.zScore/);
    const { equity: _, ...noEquity } = raw.volatility.dailyFloor;
    expect(() => parseRiskConfig({ ...raw, volatility: { ...raw.volatility, dailyFloor: noEquity } })).toThrow(/dailyFloor.equity/);
    expect(() => parseRiskConfig({ ...raw, rwaReserve: { ...raw.rwaReserve, rBase: 0 } })).toThrow(/rBase/);
    expect(() => parseRiskConfig({ ...raw, volatility: { ...raw.volatility, fatTails: 'yes' } })).toThrow(/volatility.fatTails must be a boolean/);
    expect(() => parseRiskConfig({ ...raw, volatility: { ...raw.volatility, minStudentDf: 4 } })).toThrow(/minStudentDf/);
  });
});

describe('card input', () => {
  it('needs schema 1.1+ and the fields the engine reads', () => {
    const card = makeCard() as unknown as Record<string, unknown>;
    expect(parseRiskCard(card)).toBe(card);
    // 1.1.0 cards have no oracle kind: Reflector's DEX feed is known, anything else is unknown.
    const ps = card['priceSource'] as Record<string, unknown>;
    const { kind: _k, kindSource: _s, ...oldPs } = ps;
    expect(parseRiskCard({ ...card, schemaVersion: '1.1.0', priceSource: oldPs }).priceSource).toMatchObject({ kind: 'unknown', kindSource: 'none' });
    const reflector = { ...oldPs, oracle: 'CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M' };
    expect(parseRiskCard({ ...card, schemaVersion: '1.1.0', priceSource: reflector }).priceSource).toMatchObject({ kind: 'dex', kindSource: 'known' });
    expect(() => parseRiskCard({ ...card, priceSource: { ...ps, kind: 'magic' } })).toThrow(/dex, aggregated, admin or unknown/);
    expect(() => parseRiskCard({ ...card, schemaVersion: '1.0.0' })).toThrow(/re-run the analyzer/);
    expect(() => parseRiskCard({ ...card, schemaVersion: '2.0.0' })).toThrow(/not supported/);
    const markets = card['markets'] as Record<string, unknown>;
    const pair = (markets['pairs'] as Record<string, unknown>[])[0]!;
    const bad = { ...card, markets: { ...markets, pairs: [{ ...pair, levels: undefined }] } };
    expect(() => parseRiskCard(bad)).toThrow('risk card: card.markets.pairs[0].levels must be an object');
  });
});

describe('red lines and gates', () => {
  it('refuses a clawback token whose pool does not use the adapter', () => {
    const r = run({ clawback: true, usesAdapter: false });
    expect(r.verdict.status).toBe('NOT_ELIGIBLE');
    expect(r.verdict.summary).toMatch(/cannot be collateral/);
    expect(r.verdict.reasons[0]).toMatch(/^CLAWBACK_WITHOUT_ADAPTER/);
    expect(r.recommendations).toBeNull();
    expect(r.analysis).toBeNull();
  });

  it('refuses an unreviewed custom contract and a permissioned token without liquidator auth', () => {
    expect(run({ type: 'soroban_custom' }, { plannedSetup: { liquidatorAuthorizationPlanned: true } }).verdict.reasons[0]).toMatch(/^UNREVIEWED_CUSTOM_CONTRACT/);
    const r = run({ authRequired: true }, { plannedSetup: { liquidatorAuthorizationPlanned: false } });
    expect(r.verdict.status).toBe('NOT_ELIGIBLE');
    expect(r.verdict.reasons[0]).toMatch(/^PERMISSIONED_WITHOUT_LIQUIDATOR_AUTH/);
  });

  it('refuses when there is no price source or NAV', () => {
    const r = run({ oracle: null, nav: null, bids: [], asks: [] });
    // With no oracle checked the red line asks for input; with a checked oracle without a price it triggers.
    expect(r.verdict.status).toBe('NEEDS_INPUT');
    expect(r.recommendations).toBeNull();
  });

  it('refuses when the card says liquidations cannot work', () => {
    const r = run({ liquidationLevel: 'blocked' });
    expect(r.verdict).toMatchObject({ status: 'NOT_ELIGIBLE', reasons: ['NO_MARKET: no market'] });
  });

  it('requires the adapter even without clawback', () => {
    const r = run({ usesAdapter: false });
    expect(r.verdict.status).toBe('NOT_ELIGIBLE');
    expect(codes(r)).toContain('ADAPTER_REQUIRED');
  });

  it('asks for undeclared inputs instead of guessing', () => {
    const r = run({ clawback: true, usesAdapter: null });
    expect(r.verdict.status).toBe('NEEDS_INPUT');
    expect(r.verdict.reasons[0]).toMatch(/^CLAWBACK_WITHOUT_ADAPTER/);
    expect(run({ usesAdapter: null }).verdict.reasons).toEqual([expect.stringMatching(/^ADAPTER/)]);
    // Assumptions override the card's planned setup.
    expect(run({ clawback: true, usesAdapter: null }, { plannedSetup: { usesAegisAdapter: true } }).verdict.status).toBe('RECOMMENDED');
  });

  it('needs a NAV for a NAV token and never takes the reference from a DEX-made oracle', () => {
    const r = run({ nav: null });
    expect(r.verdict.status).toBe('NEEDS_INPUT');
    expect(r.verdict.reasons[0]).toMatch(/^REFERENCE_NAV_REQUIRED/);
    // A DEX feed cannot be the reference even for a class without a NAV.
    const dex = run({ nav: null, oracleKind: 'dex' }, {}, NO_NAV_RULE);
    expect(dex.verdict.status).toBe('NEEDS_INPUT');
    expect(dex.verdict.reasons[0]).toMatch(/^NO_PRICE_SOURCE_OR_NAV: .*DEX/);
    expect(run({ nav: null, oracleKind: 'unknown' }, {}, NO_NAV_RULE).verdict.reasons[0]).toMatch(/--oracle-kind/);
    expect(run({ nav: null }, {}, NO_NAV_RULE).verdict.status).toBe('RECOMMENDED');
  });

  it('needs the backstop when the issuer can freeze or claw back', () => {
    for (const o of [{ freeze: true }, { clawback: true }, { type: 'soroban_custom' as const }]) {
      const r = run(o, { backstopUsd: undefined, plannedSetup: { customContractReviewed: true, liquidatorAuthorizationPlanned: true } });
      expect(r.verdict.status).toBe('NEEDS_INPUT');
      expect(r.verdict.reasons[0]).toMatch(/^BACKSTOP/);
    }
    expect(run({}, { backstopUsd: undefined }).verdict.status).toBe('RECOMMENDED');
  });

  it('checks the oracle against the reference NAV', () => {
    const warn = run({ oracle: 1.05 });
    expect(warn.analysis!.prices.navOracleDeviation).toBeCloseTo(0.05, 12);
    expect(codes(warn)).toContain('NAV_ORACLE_DEVIATION');
    expect(codes(run({ oracle: 1.02 }))).not.toContain('NAV_ORACLE_DEVIATION');
    const block = run({ oracle: 1.3 });
    expect(block.verdict.status).toBe('NEEDS_INPUT');
    expect(block.verdict.reasons[0]).toMatch(/^NAV_ORACLE_DEVIATION: oracle .* above the reference NAV/);
    expect(block.recommendations).toBeNull();
  });

  it('rejects bad assumptions', () => {
    expect(() => run({}, { backstopUsd: -1 })).toThrow(/backstopUsd/);
    expect(() => run({}, { liquidationDays: 0 })).toThrow(/liquidationDays/);
    expect(() => run({}, { targetPoolSizeUsd: -1 })).toThrow(/targetPoolSizeUsd/);
    expect(() => run({}, { dailyVolatility: 2 })).toThrow(/dailyVolatility/);
  });
});

describe('recommendations (synthetic token)', () => {
  // Fixture: ref = oracle 1.00 (below mid 1.005), σ 1%/day, bids 1.00 × 10k and 0.98 × 10k.
  const z = 2.326;
  const hVol = z * 0.01;

  it('applies c_factor = 1 − (h_vol + h_liq + h_iss) with the issuer add-ons', () => {
    const r = run({ freeze: true, clawback: true });
    expect(r.verdict.status).toBe('RECOMMENDED');
    const h = r.analysis!.haircuts;
    expect(h.hVol).toMatchObject({ dailyVolatility: 0.01, volatilitySource: 'observed', liquidationDays: 1 });
    expect(h.hVol.value).toBeCloseTo(hVol, 12);
    // Supply cap 20,000 sold into 1.00 × 10k + 0.98 × 10k: average loss 1%.
    expect(h.hLiq.value).toBeCloseTo(0.01, 12);
    expect(h.hIss).toEqual({ value: 0.15000000000000002, freeze: 0.05, clawback: 0.1 });
    expect(h.cFactorFromHaircuts).toBeCloseTo(1 - (hVol + 0.01 + 0.15), 12);
    expect(r.recommendations!.rwaReserve.c_factor).toMatchObject({ value: 0.81, onChain: 8_100_000 });
    expect(r.recommendations!.rwaReserve.c_factor.rationale).toContain('1 − (h_vol + h_liq + h_iss)');
  });

  it('scales h_vol with √T and uses the asset-class floor or an override for σ', () => {
    expect(run({}, { liquidationDays: 4 }).analysis!.haircuts.hVol.value).toBeCloseTo(z * 0.01 * 2, 12);
    const floored = run({ dailyVolPct: 0.05 });
    expect(floored.analysis!.haircuts.hVol).toMatchObject({ dailyVolatility: 0.002, volatilitySource: 'asset_class_floor', observedDailyVolatility: 0.0005 });
    expect(codes(floored)).toContain('VOLATILITY_FLOOR');
    expect(run({ dailyVolPct: null }).analysis!.haircuts.hVol.volatilitySource).toBe('asset_class_floor');
    expect(run({}, { dailyVolatility: 0.03 }).analysis!.haircuts.hVol).toMatchObject({ dailyVolatility: 0.03, volatilitySource: 'override' });
  });

  it('uses the upper bound and a fat-tail z for h_vol and the stress drop, the point estimate for the cap', () => {
    const plain = run();
    const thin = run({ volQuality: { dailyStdDevUpperPct: 1.2, excessKurtosis: 6, tradedHourShare: 0.9 } });
    const h = thin.analysis!.haircuts.hVol;
    const tail = fatTailZ(z, 6, CONFIG.volatility.minStudentDf);
    expect(tail.df).toBe(5);
    expect(h).toMatchObject({ dailyVolatility: 0.012, volatilitySource: 'observed_upper_bound', observedDailyVolatility: 0.01, observedUpperDailyVolatility: 0.012, bandDailyVolatility: 0.01, excessKurtosis: 6, zScoreNormal: z, studentDf: 5 });
    expect(h.zScore).toBeCloseTo(tail.z, 12);
    expect(h.zScore).toBeGreaterThan(z);
    expect(h.value).toBeCloseTo(tail.z * 0.012, 12);
    expect(thin.analysis!.manipulation.stressDrop).toBeCloseTo(tail.z * 0.012, 12);
    // Cap sizing keeps the point σ and the normal z: same cap as without the new fields.
    expect(thin.recommendations!.adapter.rwa.config.cap_bps).toBe(plain.recommendations!.adapter.rwa.config.cap_bps);
    expect(thin.recommendations!.rwaReserve.c_factor.rationale).toMatch(/95% upper bound .* fat tails \(Student-t, 5\.0 df/);
    expect(codes(thin)).not.toContain('VOLATILITY_SPARSE_DATA');
    // Thin tails (k ≤ 0) keep the normal z; the switches turn both off.
    expect(run({ volQuality: { dailyStdDevUpperPct: 1.2, excessKurtosis: -1, tradedHourShare: 1 } }).analysis!.haircuts.hVol.zScore).toBe(z);
    const off = { ...CONFIG, volatility: { ...CONFIG.volatility, useUpperBound: false, fatTails: false } };
    expect(run({ volQuality: { dailyStdDevUpperPct: 1.2, excessKurtosis: 6, tradedHourShare: 1 } }, {}, off).analysis!.haircuts.hVol).toMatchObject({ dailyVolatility: 0.01, volatilitySource: 'observed', zScore: z, studentDf: null });
  });

  it('warns when the volatility rests on sparse trading', () => {
    const r = run({ volQuality: { dailyStdDevUpperPct: 1.3, excessKurtosis: null, tradedHourShare: 0.2 } });
    expect(r.findings.find((f) => f.code === 'VOLATILITY_SPARSE_DATA')!.message).toMatch(/Only 20% of the hours .* upper bound 1\.300%/);
    expect(codes(run({ volQuality: { dailyStdDevUpperPct: 1.3, excessKurtosis: null, tradedHourShare: 0.2 } }, { dailyVolatility: 0.02 }))).not.toContain('VOLATILITY_SPARSE_DATA');
  });

  it('sizes the supply cap from liquidity and rounds it down', () => {
    const r = run({ freeze: true, clawback: true });
    const s = r.analysis!.supplyCap;
    expect(s.candidates.liquidity).toBeCloseTo(20_000 + 800 / 0.95, 6);
    expect(s).toMatchObject({ binding: 'liquidity', tokens: 20_000 });
    expect(r.recommendations!.rwaReserve.supply_cap).toMatchObject({ value: 20_000, onChain: '200000000000' });
    expect(r.recommendations!.rwaReserve.l_factor).toMatchObject({ value: 0, onChain: 0 });
  });

  it('lets a small pool bind the supply cap so B_max ≤ pool × max utilization', () => {
    const r = run({ freeze: true, clawback: true }, { targetPoolSizeUsd: 5_000 });
    const a = r.analysis!;
    expect(a.supplyCap.binding).toBe('pool_size');
    expect(a.bounds.maxBorrowUsd).toBeLessThanOrEqual(5_000 * CONFIG.debtReserve.maxUtilCeiling);
    // At this size the whole cap sells at 1.00 (h_liq = 0), so c = 1 − 0.02326 − 0.15 → 0.82,
    // and 5,000 × 0.9 / (1.035 × 0.82) = 5,302.5 → 5,300.
    expect(a.haircuts.hLiq.value).toBe(0);
    expect(r.recommendations!.rwaReserve.c_factor.value).toBe(0.82);
    expect(a.supplyCap.tokens).toBe(5_300);
    expect(r.recommendations!.debtReserve.max_util.value).toBe(0.9);
  });

  it('keeps (1 + cap) × c_factor below the stressed fair price', () => {
    // No issuer powers: haircuts alone would give 0.95, the manipulation limit gives 0.93.
    const r = run();
    const a = r.analysis!;
    expect(a.prices.capPriceUsd).toBeCloseTo(1.035, 12);
    // By hand: (1 − 0.02326 − 0.01) / 1.035 = 0.96674 / 1.035 = 0.93403 → 0.93 (see properties.test.ts).
    expect(a.haircuts.cFactorManipulationLimit).toBe(0.93);
    expect(r.recommendations!.rwaReserve.c_factor.value).toBe(0.93);
    expect(codes(r)).toContain('C_FACTOR_LIMITED_BY_MANIPULATION');
    expect((1 + 0.035) * 0.93).toBeLessThanOrEqual(1 - a.manipulation.stressDrop - CONFIG.manipulation.safetyMargin);
    expect(a.manipulation.toCap).toMatchObject({ gainUsd: 0, ruleHolds: true });
  });

  it('sets the adapter: ref, cap from normal moves, bands, window, max age, ref step; USDC fixed', () => {
    const r = run({ nav: null }, {}, NO_NAV_RULE);
    const rec = r.recommendations!;
    // cap noise = z·σ + drift/365 + half spread + mid above ref = 2.326% + 0.0137% + 0.4975% + 0.5% = 3.34% → 350 bps.
    // low band = 3 × (2.326% + 0.4975%) = 8.47% → 1000 bps floor; window = min(3600, 12 × 300);
    // ref step = (2.326% + 0.0137%) / 24 hourly steps = 0.0975% → 50 bps (the minimum), once per hour (D13).
    expect(rec.adapter.rwa.config).toEqual({
      mode: 'Guarded',
      ref_price: '100000000000000',
      cap_bps: 350,
      hard_band_bps: 2000,
      low_band_bps: 1000,
      window_secs: 3600,
      max_age_secs: 900,
      max_ref_step_bps: 50,
      min_ref_interval_secs: 3600,
    });
    // Worst case of a misused ref updater key: 1.005^24 − 1 ≈ 12.7% a day.
    expect(rec.adapter.rwa.max_ref_step_bps.rationale).toContain('12.7% per day');
    // max_util: low on the RWA reserve (inert while l_factor = 0), sized on the USDC reserve.
    expect(rec.rwaReserve.max_util.value).toBe(0.1);
    expect(rec.rwaReserve.config).toMatchObject({ l_factor: 0, util: 500_000, max_util: 1_000_000 });
    expect(rec.rwaReserve.max_util.rationale).toMatch(/l_factor = 0/);
    expect(rec.debtReserve.max_util.rationale).toMatch(/oracle attack loses at most/);
    expect(rec.adapter.debt.config).toEqual({
      mode: 'Fixed',
      ref_price: '100000000000000',
      cap_bps: 0,
      hard_band_bps: 0,
      low_band_bps: 0,
      window_secs: 0,
      max_age_secs: 0,
      max_ref_step_bps: 0,
      min_ref_interval_secs: 3600,
    });
    expect(r.analysis!.prices.refSource).toBe('oracle');
    expect(r.analysis!.manipulation.window.secs).toBe(3600);
    expect(r.analysis!.manipulation.window.lowBandPriceUsd).toBeCloseTo(0.9, 12);
    expect(codes(r)).toContain('NO_REFERENCE_NAV');
    // A NAV becomes ref_price.
    const nav = run({}, { plannedSetup: { referenceNavUsd: 1.002 } });
    expect(nav.analysis!.prices).toMatchObject({ refPriceUsd: 1.002, refSource: 'reference_nav' });
    expect(codes(nav)).not.toContain('NO_REFERENCE_NAV');
    // A slow source shortens the window to what 12 records cover.
    const slow = recommend(makeCard(), BASE, { config: { ...CONFIG, adapter: { ...CONFIG.adapter, windowSecs: 7200 } } });
    expect(slow.recommendations!.adapter.rwa.config.window_secs).toBe(3600);
  });

  it('1.6.0: a thinning market lowers the supply cap (volumeDays of traded volume), and no trades block', () => {
    const base = run();
    expect(base.analysis!.supplyCap.candidates.volume).toBeCloseTo((1_000_000 / 7) * 90, 6);
    expect(base.analysis!.supplyCap.binding).not.toBe('volume');
    expect(codes(base)).not.toContain('THIN_MARKET');
    // 700 tokens a week: at most 90 days of 100 a day = 9,000.
    const thin = run({ volume7d: { tokens: 700, trades: 50 } });
    expect(thin.analysis!.supplyCap.binding).toBe('volume');
    expect(thin.analysis!.supplyCap.tokens).toBeLessThanOrEqual(9_000);
    expect(thin.analysis!.supplyCap.tokens).toBeLessThan(base.analysis!.supplyCap.tokens);
    expect(thin.findings.find((f) => f.code === 'THIN_MARKET')!.message).toMatch(/90 days of that volume/);
    expect(thin.recommendations!.rwaReserve.supply_cap.rationale).toMatch(/traded volume/);
    // Halving the volume halves the cap.
    const thinner = run({ volume7d: { tokens: 350, trades: 50 } });
    expect(thinner.analysis!.supplyCap.tokens).toBeLessThanOrEqual(thin.analysis!.supplyCap.tokens / 2 + 1);
    // Too few trades: no market, blocked.
    const none = run({ volume7d: { tokens: 700, trades: 5 } });
    expect(none.verdict.status).toBe('NOT_ELIGIBLE');
    expect(codes(none)).toEqual(expect.arrayContaining(['THIN_MARKET', 'NO_TRADED_MARKET']));
    // volumeDays 0 switches it off.
    const off = run({ volume7d: { tokens: 700, trades: 5 } }, {}, { ...CONFIG, supplyCap: { ...CONFIG.supplyCap, volumeDays: 0 } });
    expect(off.analysis!.supplyCap.candidates.volume).toBeNull();
    expect(codes(off)).not.toContain('THIN_MARKET');
  });

  it('keeps B_max within the backstop when the issuer can freeze or claw back', () => {
    const r = run({ freeze: true, clawback: true }, { backstopUsd: 5_000 });
    const a = r.analysis!;
    expect(a.supplyCap.binding).toBe('jump_risk');
    expect(a.bounds.maxBorrowUsd).toBeLessThanOrEqual(5_000);
    expect(a.bounds.jumpRisk).toEqual({ backstopUsd: 5_000, coverage: 1 });
    expect(r.recommendations!.rwaReserve.supply_cap.rationale).toMatch(/Jump risk/);
    // Without issuer powers the backstop does not limit the cap.
    const plain = run({}, { backstopUsd: 5_000 });
    expect(plain.analysis!.supplyCap.candidates.jumpRisk).toBeNull();
    expect(plain.analysis!.bounds.jumpRisk).toBeNull();
    // A zero backstop leaves nothing to lend against a freezable token.
    expect(run({ freeze: true }, { backstopUsd: 0 }).verdict.status).toBe('NOT_ELIGIBLE');
  });

  it('counts unlocked issuer flags as a freeze power and names the backstop when it binds', () => {
    // AUTH_REVOCABLE off but not immutable: one SetOptions turns freeze on.
    const r = run({ locked: false }, { backstopUsd: 5_000 });
    expect(codes(r)).toContain('ISSUER_FLAGS_MUTABLE');
    expect(codes(r)).toContain('CLAWBACK_MAY_BE_ENABLED');
    expect(r.analysis!.supplyCap.candidates.jumpRisk).not.toBeNull();
    expect(r.analysis!.haircuts.hIss.freeze).toBeCloseTo(CONFIG.haircuts.issuerFreeze, 12);
    expect(run({ locked: false }, { backstopUsd: undefined }).verdict.reasons[0]).toMatch(/^BACKSTOP/);
    // Zero backstop: the blocking reason is the backstop, not market depth.
    const zero = run({ freeze: true }, { backstopUsd: 0 });
    expect(zero.verdict.reasons[0]).toMatch(/^NO_BACKSTOP_FOR_ISSUER_RISK/);
    expect(codes(zero)).not.toContain('NO_LIQUIDATION_DEPTH');
  });

  it('never lets a volatility override go below the class floor', () => {
    const r = run({}, { dailyVolatility: 1e-6 });
    expect(codes(r)).toContain('VOLATILITY_OVERRIDE_FLOORED');
    expect(r.analysis!.haircuts.hVol.dailyVolatility).toBeGreaterThan(1e-6);
    expect(codes(run({}, { dailyVolatility: 0.05 }))).not.toContain('VOLATILITY_OVERRIDE_FLOORED');
  });

  it('measures the gain from a push to the cap against the cheapest ask', () => {
    // Tokens on sale far below the reference make borrowing at the cap pay even with c_factor capped.
    const cheap = run({ asks: [[0.5, 1_000_000]] });
    expect(cheap.analysis!.supplyCap.binding).toBe('manipulation');
    expect(cheap.analysis!.supplyCap.candidates.manipulation).toBe(0);
    expect(cheap.verdict.reasons[0]).toMatch(/^MANIPULATION_TOO_CHEAP/);
    expect(run().analysis!.manipulation.toCap.gainUsd).toBe(0);
    expect(run().analysis!.supplyCap.binding).not.toBe('manipulation');
  });

  it('sizes max_util, util and min_collateral', () => {
    const r = run({ freeze: true, clawback: true });
    const rec = r.recommendations!;
    // B_max = 20,000 × 1.035 × 0.81 = 16,767 = 1.7% of the pool → floor 0.5.
    expect(r.analysis!.bounds.maxBorrowUsd).toBeCloseTo(20_000 * 1.035 * 0.81, 6);
    expect(rec.debtReserve.max_util).toMatchObject({ value: 0.5, onChain: 5_000_000 });
    expect(rec.debtReserve.util).toMatchObject({ value: 0.4, onChain: 4_000_000 });
    expect(rec.pool.min_collateral).toMatchObject({ value: 200, onChain: '20000000000000000' });
    expect(codes(r)).toContain('POOL_LARGER_THAN_COLLATERAL');
  });

  it('only emits configs the contracts accept, across many assumptions', () => {
    for (const days of [0.25, 1, 3, 10]) {
      for (const pool of [2_000, 100_000, 10_000_000]) {
        for (const vol of [0.001, 0.01, 0.05]) {
          const r = run({ freeze: true }, { liquidationDays: days, targetPoolSizeUsd: pool, dailyVolatility: vol });
          if (r.verdict.status !== 'RECOMMENDED') {
            expect(r.verdict.status).toBe('NOT_ELIGIBLE');
            continue;
          }
          const rec = r.recommendations!;
          expect(reserveConfigErrors(rec.rwaReserve.config)).toEqual([]);
          expect(adapterConfigErrors(rec.adapter.rwa.config)).toEqual([]);
          expect(adapterConfigErrors(rec.adapter.debt.config)).toEqual([]);
          const a = r.analysis!;
          expect(a.bounds.maxBorrowUsd).toBeLessThanOrEqual(BASE.backstopUsd! + 1e-6);
          expect(a.bounds.maxBorrowUsd).toBeLessThanOrEqual(pool * CONFIG.debtReserve.maxUtilCeiling + 1e-6);
          expect((a.prices.capPriceUsd / a.prices.refPriceUsd) * rec.rwaReserve.c_factor.value).toBeLessThanOrEqual(1 - a.manipulation.stressDrop);
          expect(rec.debtReserve.util.value).toBeLessThan(rec.debtReserve.max_util.value);
        }
      }
    }
  });

  it('refuses a token whose haircuts leave too little', () => {
    const r = run({ freeze: true, clawback: true }, { dailyVolatility: 0.2, liquidationDays: 2 });
    expect(r.verdict.status).toBe('NOT_ELIGIBLE');
    expect(codes(r)).toContain('C_FACTOR_TOO_LOW');
    expect(r.analysis).not.toBeNull();
    expect(r.recommendations).toBeNull();
  });

  it('refuses a token the market cannot absorb', () => {
    const r = run({ bids: [[0.5, 1_000]] });
    expect(r.verdict.status).toBe('NOT_ELIGIBLE');
    expect(codes(r)).toContain('NO_LIQUIDATION_DEPTH');
  });
});

describe('manipulation (synthetic token with an empty XLM pair)', () => {
  const r = run({ freeze: true, clawback: true, xlmBook: { bids: [[5, 10]], asks: [[30, 10]] } });
  const m = r.analysis!.manipulation;

  it('flags venues that can be pushed to the cap or the breaker for free', () => {
    expect(m.toCap.cheapest).toMatchObject({ venue: 'sdex:native', grossUsd: 0, free: true });
    expect(m.toHardBand.cheapest).toMatchObject({ venue: 'sdex:native', free: true });
    expect(codes(r)).toEqual(expect.arrayContaining(['CHEAP_VENUE', 'BREAKER_CHEAP_TO_TRIP', 'DOWNWARD_CHEAP']));
  });

  it('holds the rule with the adapter because the cap gains nothing', () => {
    expect(m.toCap.gainUsd).toBe(0);
    expect(m.toCap.ruleHolds).toBe(true);
    expect(m.breakEvenDrop).toBeCloseTo(1 - 1.035 * 0.81, 12);
    expect(m.toCap.ruleHoldsUpToDrop).toBeCloseTo(m.breakEvenDrop, 12); // cost 0: no extra room
    expect(r.verdict.reasons[1]).toMatch(/gains nothing/);
  });

  it('fails the rule without the adapter (YieldBlox)', () => {
    for (const w of m.withoutAdapter) {
      expect(w.maxBorrowUsd).toBeCloseTo(20_000 * w.multiple * 0.81, 6);
      expect(w.gainUsd).toBeGreaterThan(0);
      expect(w.ruleHolds).toBe(false);
    }
    expect(m.withoutAdapter.map((w) => w.multiple)).toEqual([10, 100]);
  });

  it('reports what pushing down costs', () => {
    expect(m.downward.map((d) => d.movePct)).toEqual([5, 10, 25]);
    expect(m.downward[0]!.cheapest).toMatchObject({ venue: 'sdex:native', free: true });
  });

  it('measures the downward bound without changing the supply cap (D12)', () => {
    const d = m.downwardRule;
    // D14: drops pass at once, so no band protects a borrower.
    expect(d.safeHealthFactor).toBe(1);
    expect(d.incentive).toBeCloseTo(1 + (1 - r.recommendations!.rwaReserve.c_factor.value) / 2, 12);
    // A free venue: one push below the band costs nothing, so the rule fails and only warns.
    expect(d.ruleHolds).toBe(false);
    expect(d.supplyCapWhereRuleHolds).toBe(0);
    expect(d.points.every((p) => p.movePct > 0)).toBe(true);
    expect(codes(r)).toContain('DOWNWARD_UNBOUNDED');
    expect(r.analysis!.supplyCap.binding).not.toBe('downward');
  });

  it('reports DOWNWARD_BOUND when a one-record push down costs more than it takes', () => {
    // Deep bids just under the fair price: even a 1% push sells millions of tokens below it.
    const r2 = run({ bids: [[0.999, 5_000_000], [0.99, 5_000_000], [0.95, 50_000_000], [0.85, 50_000_000], [0.5, 500_000_000]] }, { targetPoolSizeUsd: 10_000 });
    const d = r2.analysis!.manipulation.downwardRule;
    expect(d.ruleHolds).toBe(true);
    expect(codes(r2)).toContain('DOWNWARD_BOUND');
    for (const p of d.points) expect(p.costUsd).toBeGreaterThanOrEqual(d.k * p.gainUsd);
  });

  it('limits the supply cap when manipulation can gain and costs little', () => {
    // A config without the c_factor guard: k-rule must then bind the cap.
    const loose = { ...CONFIG, manipulation: { ...CONFIG.manipulation, safetyMargin: -1 }, cFactor: { ...CONFIG.cFactor, max: 0.99 } };
    const r2 = recommend(makeCard({ asks: [[1.01, 100]] }), { ...BASE, dailyVolatility: 0.001 }, { config: loose as RiskConfig });
    const a = r2.analysis!;
    expect(a.manipulation.toCap.gainUsd).toBeGreaterThan(0);
    expect(a.supplyCap.binding).toBe('manipulation');
    const cost = Math.max(0, a.manipulation.toCap.cheapest!.netUsd);
    expect(cost).toBeGreaterThanOrEqual(a.manipulation.toCap.k * a.manipulation.toCap.gainUsd - 1e-9);
    expect(a.manipulation.toCap.ruleHolds).toBe(true);
  });
});

describe('real data: USTRY on mainnet (analyzer example card)', () => {
  const card = parseRiskCard(JSON.parse(readFileSync(new URL('../../analyzer/examples/ustry-mainnet.json', import.meta.url), 'utf8')));

  it('needs the adapter, a NAV and a backstop declared, then recommends with warnings', () => {
    expect(card.priceSource).toMatchObject({ kind: 'dex' });
    expect(recommend(card, BASE, { config: CONFIG }).verdict.status).toBe('NEEDS_INPUT');
    expect(recommend(card, { ...BASE, plannedSetup: { usesAegisAdapter: false } }, { config: CONFIG }).verdict.status).toBe('NOT_ELIGIBLE');
    // Reflector's DEX feed cannot be its own reference (YieldBlox).
    const noNav = recommend(card, { ...BASE, plannedSetup: { usesAegisAdapter: true } }, { config: CONFIG });
    expect(noNav.verdict.status).toBe('NEEDS_INPUT');
    expect(noNav.verdict.reasons.join(' ')).toMatch(/NO_PRICE_SOURCE_OR_NAV.*DEX/);
    const setup = { usesAegisAdapter: true, referenceNavUsd: 1.08 };
    expect(recommend(card, { ...BASE, backstopUsd: undefined, plannedSetup: setup }, { config: CONFIG }).verdict.reasons[0]).toMatch(/^BACKSTOP/);
    const r = recommend(card, { ...BASE, backstopUsd: 62_500, plannedSetup: setup }, { config: CONFIG });
    expect(r.verdict.status).toBe('RECOMMENDED');
    expect(r.analysis!.supplyCap.binding).toBe('jump_risk');
    expect(r.analysis!.bounds.maxBorrowUsd).toBeLessThanOrEqual(62_500);
    const rec = r.recommendations!;
    expect(r.analysis!.haircuts.hIss.value).toBeCloseTo(0.15, 12); // freeze + clawback
    expect(rec.rwaReserve.c_factor.value).toBeGreaterThan(0.7);
    expect(rec.rwaReserve.c_factor.value).toBeLessThan(0.85);
    expect(reserveConfigErrors(rec.rwaReserve.config)).toEqual([]);
    expect(adapterConfigErrors(rec.adapter.rwa.config)).toEqual([]);
    expect(r.findings.map((f) => f.code)).toEqual(expect.arrayContaining(['SAC_ADMIN_NOT_ISSUER', 'CHEAP_VENUE']));
    expect(r.findings.map((f) => f.code)).not.toContain('NO_REFERENCE_NAV');
    for (const w of r.analysis!.manipulation.withoutAdapter) expect(w.ruleHolds).toBe(false);
  });
});

describe('tail math', () => {
  it('matches t and normal tables', () => {
    expect(lnGamma(5)).toBeCloseTo(Math.log(24), 12);
    expect(lnGamma(0.5)).toBeCloseTo(Math.log(Math.sqrt(Math.PI)), 12);
    expect(normalCdf(2.326)).toBeCloseTo(0.98999, 4);
    expect(normalCdf(-1.645)).toBeCloseTo(0.05, 3);
    expect(studentTCdf(0, 7)).toBeCloseTo(0.5, 12);
    expect(studentTCdf(-2.015, 5)).toBeCloseTo(0.05, 4);
    // t_0.99: df 5 → 3.365, df 10 → 2.764, df 30 → 2.457 (tables).
    expect(studentTQuantile(0.99, 5)).toBeCloseTo(3.365, 3);
    expect(studentTQuantile(0.99, 10)).toBeCloseTo(2.764, 3);
    expect(studentTQuantile(0.99, 30)).toBeCloseTo(2.457, 3);
    expect(() => studentTQuantile(0.4, 5)).toThrow(RangeError);
  });

  it('widens z only for fat tails and stays bounded by the minimum df', () => {
    expect(fatTailZ(2.326, null, 4.5)).toEqual({ z: 2.326, df: null });
    expect(fatTailZ(2.326, 0, 4.5)).toEqual({ z: 2.326, df: null });
    const mild = fatTailZ(2.326, 0.5, 4.5);
    expect(mild.df).toBe(16);
    expect(mild.z).toBeGreaterThan(2.326);
    // Huge kurtosis hits the floor: t(4.5) at 99%, unit variance ≈ 2.6.
    const wild = fatTailZ(2.326, 1e6, 4.5);
    expect(wild.df).toBe(4.5);
    expect(wild.z).toBeCloseTo(studentTQuantile(normalCdf(2.326), 4.5) * Math.sqrt(2.5 / 4.5), 12);
    expect(wild.z).toBeLessThan(2.7);
  });
});
