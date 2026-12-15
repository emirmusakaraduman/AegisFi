import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bandOf, boundPrice, capPrice, checkPrice, checkPriceNav, lastprice, pokeStored, refCoversRecords, refCoversSource, refMove, standbyPrice, storable, usableStored, validateConfig, withinStep, type AssetConfig, type PriceData } from '../src/adapter.ts';

/**
 * Vectors written by the contract's own test
 * (contracts/aegis-adapter/src/test.rs, parity::adapter_vectors_match_the_fixture):
 * pure `check_price` results, `lastprice` answers of the deployed contract
 * and `set_asset_config` acceptance. The Rust test fails if this file is out
 * of date with the contract, so both sides are pinned to the same answers.
 */
type ConfigJson = { mode: 'Guarded' | 'Fixed'; refPrice: string; capBps: number; hardBandBps: number; lowBandBps: number; windowSecs: string; maxAgeSecs: string; maxRefStepBps: number; minRefIntervalSecs: string; navCheck: { disagreeBps: number; confirmSecs: string; navMaxAgeSecs: string; fallbackSecs?: string } | null };
type PdJson = { price: string; timestamp: string } | null;
interface Fixture {
  checkPrice: { config: ConfigJson; source: PdJson; now: string; result: PdJson }[];
  lastprice: { config: ConfigJson | null; source: PdJson; now: string; result: PdJson }[];
  window: { config: ConfigJson; source: PdJson; history: NonNullable<PdJson>[]; now: string; result: PdJson }[];
  stored: { config: ConfigJson; source: PdJson; history: NonNullable<PdJson>[]; stored: PdJson; now: string; result: PdJson }[];
  storable: { config: ConfigJson; source: PdJson; now: string; result: PdJson }[];
  refCovers: { config: ConfigJson; newRef: string; source: string; allowed: boolean }[];
  refCoversRecords: { config: ConfigJson; newRef: string; records: { price: string; timestamp: string }[]; now: string; allowed: boolean }[];
  withinStep: { old: string; new: string; stepBps: number; allowed: boolean }[];
  boundPrice: { config: ConfigJson; price: PdJson; result: PdJson }[];
  refMoves: { config: ConfigJson; newRef: string; latest: PdJson; history: NonNullable<PdJson>[]; now: string; result: string }[];
  sequences: { config: ConfigJson; steps: { now: string; wrote: PdJson; latest: PdJson; history: NonNullable<PdJson>[]; op: 'read' | 'poke'; result: PdJson; stored: PdJson }[] }[];
  nav: { config: ConfigJson; source: PdJson; history: NonNullable<PdJson>[]; stored: PdJson; nav: PdJson; now: string; result: PdJson; held: boolean }[];
  standby: { config: ConfigJson; stored: PdJson; nav: PdJson; now: string; result: PdJson }[];
  validate: { config: ConfigJson; valid: boolean }[];
}

const fixture = JSON.parse(readFileSync(new URL('./fixtures/adapter-vectors.json', import.meta.url), 'utf8')) as Fixture;

const cfg = (c: ConfigJson): AssetConfig => ({
  mode: c.mode,
  refPrice: BigInt(c.refPrice),
  capBps: c.capBps,
  hardBandBps: c.hardBandBps,
  lowBandBps: c.lowBandBps,
  windowSecs: BigInt(c.windowSecs),
  maxAgeSecs: BigInt(c.maxAgeSecs),
  maxRefStepBps: c.maxRefStepBps,
  minRefIntervalSecs: BigInt(c.minRefIntervalSecs),
  navCheck: c.navCheck === null ? null : { disagreeBps: c.navCheck.disagreeBps, confirmSecs: BigInt(c.navCheck.confirmSecs), navMaxAgeSecs: BigInt(c.navCheck.navMaxAgeSecs), fallbackSecs: BigInt(c.navCheck.fallbackSecs ?? '0') },
});
const pd = (p: PdJson): PriceData | null => (p === null ? null : { price: BigInt(p.price), timestamp: BigInt(p.timestamp) });
const show = (p: PriceData | null) => (p === null ? null : { price: p.price.toString(), timestamp: p.timestamp.toString() });

describe('TypeScript adapter == Soroban contract', () => {
  it('check_price: every vector, including i128 overflow edges', () => {
    let some = 0;
    let capped = 0;
    for (const v of fixture.checkPrice) {
      const got = checkPrice(cfg(v.config), pd(v.source)!, BigInt(v.now));
      expect(show(got), JSON.stringify(v)).toEqual(v.result);
      if (got) {
        some++;
        if (got.price !== BigInt(v.source!.price)) {
          capped++;
          // The contract's clamped price is exactly cap_price, so capPrice is pinned too.
          expect(got.price).toBe(capPrice(cfg(v.config)));
        }
      }
    }
    // The vectors exercise every branch: None, pass-through and cap.
    expect(fixture.checkPrice.length).toBeGreaterThan(2_400);
    expect(some).toBeGreaterThan(500);
    expect(capped).toBeGreaterThan(200);
    expect(fixture.checkPrice.length - some).toBeGreaterThan(500);
  });

  it('lastprice: answers of the deployed contract (Guarded, Fixed, unconfigured, no source price)', () => {
    for (const v of fixture.lastprice) {
      const got = lastprice(v.config === null ? null : cfg(v.config), pd(v.source), BigInt(v.now));
      expect(show(got), JSON.stringify(v)).toEqual(v.result);
    }
    expect(fixture.lastprice.some((v) => v.config === null)).toBe(true);
    expect(fixture.lastprice.some((v) => v.config?.mode === 'Fixed')).toBe(true);
    expect(fixture.lastprice.some((v) => v.source === null && v.config?.mode === 'Guarded')).toBe(true);
  });

  it("window (D11): contract answers with the mock's history, and random pure vectors", () => {
    let fallback = 0;
    let confirmedDrop = 0;
    let atCap = 0;
    for (const v of fixture.window) {
      const history = v.history.map((r) => pd(r)!);
      const c = cfg(v.config);
      const got = checkPrice(c, pd(v.source)!, BigInt(v.now), history);
      expect(show(got), JSON.stringify(v)).toEqual(v.result);
      if (got && got.timestamp !== BigInt(v.source!.timestamp)) fallback++;
      else if (got && got.price < BigInt(v.config.refPrice)) confirmedDrop++;
      else if (got && bandOf(c, BigInt(v.source!.price)) === 'Above') atCap++;
    }
    expect(fixture.window.length).toBeGreaterThan(1_800);
    expect(fallback).toBeGreaterThan(100);
    expect(confirmedDrop).toBeGreaterThan(100);
    // D15: above the band with no good record left is the cap, never null.
    expect(atCap).toBeGreaterThan(100);
  });

  it('stored last good price (D15): random stored records next to the window', () => {
    let fromStore = 0;
    let rejected = 0;
    for (const v of fixture.stored) {
      const c = cfg(v.config);
      const stored = pd(v.stored)!;
      const got = checkPrice(c, pd(v.source)!, BigInt(v.now), v.history.map((r) => pd(r)!), stored);
      expect(show(got), JSON.stringify(v)).toEqual(v.result);
      if (got && got.timestamp === stored.timestamp && got.timestamp !== BigInt(v.source!.timestamp)) fromStore++;
      if (bandOf(c, BigInt(v.source!.price)) === 'Above' && usableStored(c, stored, BigInt(v.now)) === null) rejected++;
    }
    expect(fixture.stored.length).toBeGreaterThan(1_000);
    expect(fromStore).toBeGreaterThan(20);
    expect(rejected).toBeGreaterThan(50);
  });

  it('storable (D16): what poke stores, clamped to the cap', () => {
    let clamped = 0;
    for (const v of fixture.storable) {
      const got = storable(cfg(v.config), pd(v.source)!, BigInt(v.now));
      expect(show(got), JSON.stringify(v)).toEqual(v.result);
      if (got && got.price < BigInt(v.source!.price)) clamped++;
    }
    expect(fixture.storable.length).toBeGreaterThan(1_000);
    expect(clamped).toBeGreaterThan(50);
  });

  it('ref_covers_source (D16): a ref drop cannot pull the cap below the fresh source', () => {
    for (const v of fixture.refCovers) expect(refCoversSource(cfg(v.config), BigInt(v.newRef), BigInt(v.source)), JSON.stringify(v)).toBe(v.allowed);
    expect(fixture.refCovers.some((v) => v.allowed)).toBe(true);
    expect(fixture.refCovers.some((v) => !v.allowed)).toBe(true);
  });

  it('ref_covers_records (D13): a ref cut must cover the source window, not just its latest price', () => {
    for (const v of fixture.refCoversRecords) {
      const records = v.records.map((r) => ({ price: BigInt(r.price), timestamp: BigInt(r.timestamp) }));
      expect(refCoversRecords(cfg(v.config), BigInt(v.newRef), records, BigInt(v.now)), JSON.stringify(v)).toBe(v.allowed);
    }
    expect(fixture.refCoversRecords.some((v) => v.allowed)).toBe(true);
    expect(fixture.refCoversRecords.some((v) => !v.allowed)).toBe(true);
  });

  it('sequences (D15, D16): reads store nothing, pokes store the clamped record, through the contract', () => {
    let pokes = 0;
    let fallbacks = 0;
    for (const seq of fixture.sequences) {
      const c = cfg(seq.config);
      let stored: PriceData | null = null;
      for (const step of seq.steps) {
        const now = BigInt(step.now);
        const latest = pd(step.latest);
        const history = step.history.map((r) => pd(r)!);
        const got = lastprice(c, latest, now, history, stored);
        expect(show(got), JSON.stringify(step)).toEqual(step.result);
        if (step.op === 'poke') {
          pokes++;
          stored = pokeStored(c, latest, now, got, stored);
        }
        expect(show(stored), JSON.stringify(step)).toEqual(step.stored);
        if (got && latest && got.timestamp !== latest.timestamp) fallbacks++;
      }
    }
    expect(pokes).toBeGreaterThan(100);
    expect(fallbacks).toBeGreaterThan(20);
  });

  it('NAV check (D17): pure vectors and contract answers with a mock NAV feed', () => {
    let held = 0;
    for (const v of fixture.nav) {
      const c = cfg(v.config);
      const plain = checkPrice(c, pd(v.source)!, BigInt(v.now), v.history.map((r) => pd(r)!), pd(v.stored));
      const got = checkPriceNav(c, pd(v.source)!, BigInt(v.now), v.history.map((r) => pd(r)!), pd(v.stored), pd(v.nav));
      expect(show(got?.out ?? null), JSON.stringify(v)).toEqual(v.result);
      expect(got?.held != null, JSON.stringify(v)).toBe(v.held);
      if (got?.held) {
        held++;
        // Never lower than without the NAV, never above ref × (1 − disagree).
        expect(got.out.price > plain!.price).toBe(true);
        expect(got.out.price * 10_000n <= c.refPrice * (10_000n - BigInt(c.navCheck!.disagreeBps))).toBe(true);
      } else expect(show(got?.out ?? null)).toEqual(show(plain));
    }
    expect(fixture.nav.length).toBeGreaterThan(1_500);
    expect(held).toBeGreaterThan(100);
  });

  it('standby_price (D19): every vector, pure and through the contract, and lastprice uses it when the source is out', () => {
    let some = 0;
    for (const v of fixture.standby) {
      const c = cfg(v.config);
      const got = standbyPrice(c, pd(v.stored), BigInt(v.now), pd(v.nav));
      expect(show(got), JSON.stringify(v)).toEqual(v.result);
      if (got !== null) {
        some++;
        // Source out: lastprice answers the standby; source stale: the same.
        expect(show(lastprice(c, null, BigInt(v.now), null, pd(v.stored), pd(v.nav)))).toEqual(v.result);
      }
    }
    expect(fixture.standby.length).toBeGreaterThan(1_500);
    expect(some).toBeGreaterThan(100);
    expect(fixture.standby.length - some).toBeGreaterThan(100);
  });

  it('within_step and bound_price: every vector, overflow edges included', () => {
    for (const v of fixture.withinStep) expect(withinStep(BigInt(v.old), BigInt(v.new), v.stepBps), JSON.stringify(v)).toBe(v.allowed);
    expect(fixture.withinStep.some((v) => v.allowed)).toBe(true);
    expect(fixture.withinStep.some((v) => !v.allowed)).toBe(true);
    for (const v of fixture.boundPrice) expect(show(boundPrice(cfg(v.config), pd(v.price)!)), JSON.stringify(v)).toEqual(v.result);
    expect(fixture.boundPrice.length).toBeGreaterThan(20);
  });

  it('set_ref_price: every outcome of the contract equals refMove', () => {
    const seen = new Set<string>();
    for (const v of fixture.refMoves) {
      const c = cfg(v.config);
      const now = BigInt(v.now);
      const latest = pd(v.latest);
      // The contract reads the source's latest price and counts it only when it is fresh.
      const fresh = latest !== null && latest.price > 0n && latest.timestamp <= now && now - latest.timestamp <= c.maxAgeSecs ? latest.price : null;
      const window = { records: v.history.map((r) => ({ price: BigInt(r.price), timestamp: BigInt(r.timestamp) })), now };
      expect(refMove(c, BigInt(v.newRef), fresh, window), JSON.stringify(v)).toBe(v.result);
      seen.add(v.result);
    }
    // The vectors reach every outcome, so a change that drops one cannot pass unseen.
    expect([...seen].sort()).toEqual(['FixedRefLocked', 'InvalidConfig', 'RefBelowSource', 'RefStepTooLarge', 'ok']);
  });

  it('validate: what set_asset_config accepts', () => {
    for (const v of fixture.validate) expect(validateConfig(cfg(v.config)), JSON.stringify(v)).toBe(v.valid);
    const valid = fixture.validate.filter((v) => v.valid).length;
    expect(valid).toBeGreaterThan(3);
    expect(fixture.validate.length - valid).toBeGreaterThan(10);
  });

  it('cap_price of the contract tests: 1.05 + 2% = 1.071', () => {
    const c: AssetConfig = { mode: 'Guarded', refPrice: 105_000_000_000_000n, capBps: 200, hardBandBps: 5_000, lowBandBps: 2_000, windowSecs: 0n, maxAgeSecs: 900n, maxRefStepBps: 100, minRefIntervalSecs: 3_600n };
    expect(capPrice(c)).toBe(107_100_000_000_000n);
    expect(capPrice({ ...c, refPrice: 2n ** 126n })).toBeNull();
  });
});
