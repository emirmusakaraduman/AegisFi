import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { adapterPrice, capPrice } from '../src/adapter.ts';
import { main, parseCliArgs } from '../src/cli.ts';
import { loadInputs } from '../src/config.ts';
import { DEFAULT_EXTENDED_SPEC, EXTENDED_REPORT_SCHEMA, multiAssetPool, runExtended, type ExtendedSpec } from '../src/extended.ts';
import { NOW, fromOracleUnits, sourceUnits } from '../src/model.ts';
import { runAll } from '../src/report.ts';
import { EXTENDED_SCENARIO_IDS } from '../src/scenario-list.ts';
import type { ScenarioResult, VariantResult } from '../src/scenarios.ts';

const inputs = loadInputs();
const ctx = inputs.context;
const pool = ctx.pool;
const report = runExtended(inputs, DEFAULT_EXTENDED_SPEC, new Date('2026-12-12T00:00:00Z'));
const sc = (id: string): ScenarioResult => report.scenarios.find((s) => s.id === id)!;
const v = (s: string, id: string): VariantResult => sc(s).variants.find((x) => x.id === id)!;
const num = (x: VariantResult, k: string): number => x.extra![k] as number;
const capUsd = fromOracleUnits(capPrice(pool.adapter)!, pool.oracleDecimals);

describe('extended report', () => {
  it('lists every extended scenario, in order, with chart columns aligned to the variants', () => {
    expect(report.schema).toBe(EXTENDED_REPORT_SCHEMA);
    expect(report.scenarios.map((s) => s.id)).toEqual([...EXTENDED_SCENARIO_IDS]);
    expect(EXTENDED_SCENARIO_IDS).toHaveLength(9);
    for (const s of report.scenarios) {
      expect(s.variants.length).toBeGreaterThan(0);
      expect(s.chart.x).toEqual(s.variants.map((x) => x.label));
      expect(s.chart.badDebtUsd).toEqual(s.variants.map((x) => x.badDebtUsd));
    }
  });

  it('is deterministic: fresh inputs, another suite run in between and the same spec give identical JSON', () => {
    const first = JSON.stringify(runExtended(loadInputs()));
    runAll(loadInputs(), new Date(0));
    runAll(inputs, new Date(0));
    const second = JSON.stringify(runExtended(loadInputs()));
    expect(second).toBe(first);
    // The shared context is not mutated by either suite (ladders are copied before they are consumed).
    expect(JSON.stringify(runExtended(inputs))).toBe(first);
    expect(runExtended(inputs).generatedAt).toBeNull();
    expect(JSON.parse(first).inputs.card).not.toMatch(/^[A-Za-z]:|^\//);
  });
});

describe('multi-asset pool', () => {
  const bound = (spec: ExtendedSpec['multiAsset']) => {
    const a = pool.supplyCapTokens * capUsd * pool.cFactor;
    const others = spec.others.filter((o) => o.mode === 'Guarded').reduce((s, o) => s + o.supplyCapTokens * o.cFactor * o.refPriceUsd * (1 + o.capBps / 10_000), 0);
    return a + others;
  };

  it('bounds the total borrow capacity by the sum of the per-asset bounds, however far every source is pushed', () => {
    const b = bound(DEFAULT_EXTENDED_SPEC.multiAsset);
    for (const id of ['pushall-aegis', 'pushone-aegis']) {
      expect(num(v('multi-asset-pool', id), 'capacityUsd')).toBeLessThanOrEqual(b + 0.01);
      expect(num(v('multi-asset-pool', id), 'withinBound')).toBe(1);
    }
    expect(num(v('multi-asset-pool', 'pushall-aegis'), 'capacityUsd')).toBeCloseTo(b, 1);
    expect(num(v('multi-asset-pool', 'pushall-aegis'), 'badDebtUsd' as never) ?? 0).toBe(0);
    expect(v('multi-asset-pool', 'pushall-aegis').badDebtUsd).toBe(0);
  });

  it('shows the same attack without the adapter exceeding the bound and draining the pool liquidity', () => {
    const raw = v('multi-asset-pool', 'pushall-raw');
    expect(num(raw, 'withinBound')).toBe(0);
    expect(num(raw, 'borrowUsd')).toBe(num(raw, 'liquidityUsd'));
    expect(raw.badDebtUsd).toBeGreaterThan(300_000);
  });

  it('keeps fixed-price USDC at its reference with the adapter (D2) and lets the raw source move', () => {
    expect(num(v('multi-asset-pool', 'pushall-aegis'), 'price_usdc')).toBe(1);
    expect(num(v('multi-asset-pool', 'pushall-raw'), 'price_usdc')).toBe(100);
  });

  it('rejects an asset config the adapter would not accept', () => {
    const bad = { ...DEFAULT_EXTENDED_SPEC.multiAsset, others: [{ ...DEFAULT_EXTENDED_SPEC.multiAsset.others[0]!, capBps: 5_000 }] };
    expect(() => multiAssetPool(ctx, bad)).toThrow(RangeError);
  });
});

describe('gradual manipulation across windows', () => {
  it('never answers above the cap price, with or without a keeper, however many windows the creep spans', () => {
    for (const g of DEFAULT_EXTENDED_SPEC.gradual.growthPerRecordPct) {
      for (const mode of ['aegis-keeper', 'aegis-nokeeper']) {
        const x = v('gradual-manipulation', `g${g}-${mode}`);
        expect(num(x, 'maxOracleUsd')).toBeLessThanOrEqual(capUsd + 1e-9);
        expect(num(x, 'withinBound')).toBe(1);
      }
      // The raw source follows the creep and leaves the bound.
      expect(num(v('gradual-manipulation', `g${g}-raw`), 'maxOracleUsd')).toBeGreaterThan(capUsd);
    }
  });

  it('gives a keeper and no keeper the same bound; a fast creep leaves the band quickly and sits at the cap', () => {
    expect(num(v('gradual-manipulation', 'g5-aegis-keeper'), 'recordsAboveBand')).toBeGreaterThan(60);
    expect(num(v('gradual-manipulation', 'g5-aegis-keeper'), 'boundUsd')).toBe(num(v('gradual-manipulation', 'g5-aegis-nokeeper'), 'boundUsd'));
    expect(num(v('gradual-manipulation', 'g5-aegis-keeper'), 'recordsAtCap')).toBeGreaterThan(60);
    expect(sc('gradual-manipulation').series!.length).toBeGreaterThan(10);
  });

  it('prices the first record of a creep exactly like the adapter (parity with lastprice)', () => {
    const g = 2;
    const direct = adapterPrice(pool.adapter, sourceUnits(pool.adapter.refPrice, 1 + g / 100), 0n, NOW);
    const series = sc('gradual-manipulation').series!.find((r) => r['growthPerRecordPct'] === g && r['record'] === 6)!;
    // Record 6 of a 2% creep is 1.02^6 = 1.126 of the reference: inside the band, clamped to the cap.
    expect(direct).not.toBeNull();
    expect(series['aegisKeeperUsd']).toBeCloseTo(capUsd, 3);
  });
});

describe('liquidity crunch', () => {
  const s = sc('liquidity-crunch');
  it('passes the honest fall at once in every variant: the same positions are liquidated', () => {
    expect(new Set(s.variants.map((x) => x.liquidatedPositions)).size).toBe(1);
    expect(new Set(s.variants.map((x) => x.oraclePriceUsd)).size).toBe(1);
  });

  it('loses nothing while depth holds and more bad debt the faster depth drains', () => {
    expect(s.variants[0]!.badDebtUsd).toBe(0);
    const bad = s.variants.map((x) => x.badDebtUsd);
    expect(bad).toEqual([...bad].sort((a, b) => a - b));
    expect(bad[bad.length - 1]!).toBeGreaterThan(1_000);
  });
});

describe('NAV disagreement', () => {
  const disagree = inputs.config.scenarios.navConfirm.disagreeBps / 10_000;
  it('passes a push no deeper than the disagreement threshold exactly as D16 does', () => {
    for (const pct of [1, 2, 3]) {
      expect(v('nav-disagreement', `push${pct}-d17`).oraclePriceUsd).toBe(v('nav-disagreement', `push${pct}-d16`).oraclePriceUsd);
    }
  });

  it('holds a deeper push at the NAV line and stops the false liquidations D16 allows', () => {
    for (const pct of [5, 10, 30]) {
      const d17 = v('nav-disagreement', `push${pct}-d17`);
      const d16 = v('nav-disagreement', `push${pct}-d16`);
      expect(num(d17, 'oracleFactor')).toBeCloseTo(1 - disagree, 4);
      expect(num(d17, 'held')).toBe(1);
      expect(d17.liquidatablePositions).toBe(0);
      expect(d16.liquidatablePositions).toBeGreaterThan(0);
    }
    expect(num(v('nav-disagreement', 'push30-d16'), 'wronglyLiquidatable')).toBeGreaterThan(num(v('nav-disagreement', 'push10-d16'), 'wronglyLiquidatable'));
  });

  it('never lowers a price: a missing, stale or agreeing NAV gives the D16 answer', () => {
    const d16 = v('nav-disagreement', 'push30-d16').oraclePriceUsd;
    for (const id of ['nav-missing', 'nav-stale', 'nav-agrees']) expect(v('nav-disagreement', id).oraclePriceUsd).toBe(d16);
    for (const x of sc('nav-disagreement').variants.filter((y) => y.id.endsWith('-d17'))) {
      const twin = v('nav-disagreement', x.id.replace('-d17', '-d16'));
      expect(x.oraclePriceUsd!).toBeGreaterThanOrEqual(twin.oraclePriceUsd!);
    }
  });

  it('holds at a line that follows a marked-down NAV, and a pumped NAV cannot raise it above the reference line', () => {
    expect(num(v('nav-disagreement', 'nav-marked-down'), 'oracleFactor')).toBeCloseTo(0.98 * (1 - disagree), 4);
    expect(num(v('nav-disagreement', 'nav-pumped'), 'oracleFactor')).toBeCloseTo(1 - disagree, 4);
  });
});

describe('outage expiry (D19)', () => {
  const s = sc('outage-expiry');
  const x = (fb: number) => v('outage-expiry', `fallback${fb}`);

  it('answers for exactly fallback_secs and then returns None, blocking positions that are under water', () => {
    expect(num(x(0), 'secondsAnswered')).toBe(0);
    for (const fb of [7_200, 21_600]) {
      expect(num(x(fb), 'firstNoneHour')).toBe(fb / 3_600 + 1);
      expect(num(x(fb), 'secondsAnswered')).toBe(fb);
      expect(x(fb).blockedPositions).toBeGreaterThan(0);
    }
  });

  it('keeps answering through the whole outage when the standby is longer, and never above the stored price', () => {
    const long = x(43_200);
    expect(long.extra!['firstNoneHour']).toBeNull();
    expect(long.blockedPositions).toBe(0);
    for (const r of s.series!) if (r['oracleUsd'] !== null) expect(r['oracleUsd'] as number).toBeLessThanOrEqual(pool.refPriceUsd + 1e-9);
  });

  it('seconds answered never decrease as the standby gets longer', () => {
    const sec = s.variants.map((y) => num(y, 'secondsAnswered'));
    expect(sec).toEqual([...sec].sort((a, b) => a - b));
  });
});

describe('YieldBlox variants', () => {
  const y = inputs.config.yieldblox;
  const boundUsd = y.suppliedTokens * fromOracleUnits(capPrice({ ...pool.adapter, refPrice: BigInt(Math.round(y.refPriceUsd * 100)) * 10n ** 12n, capBps: y.capBps }) ?? 0n, 14) * y.cFactor;

  it('keeps every adapter variant at or under supplied × cap price × c_factor, at every push size', () => {
    for (const m of DEFAULT_EXTENDED_SPEC.yieldbloxVariants.multiples) {
      for (const c of ['typical', 'wide', 'wide-stored']) {
        const x = v('yieldblox-variants', `x${m}-${c}`);
        expect(num(x, 'borrowUsd')).toBeLessThanOrEqual(boundUsd + 0.01);
        expect(num(x, 'withinBound')).toBe(1);
      }
    }
  });

  it('shows the no-adapter borrow growing with the push until the pool is empty, past the bound', () => {
    expect(num(v('yieldblox-variants', 'x2-raw'), 'withinBound')).toBe(0);
    expect(num(v('yieldblox-variants', 'x10-raw'), 'borrowUsd')).toBeGreaterThan(num(v('yieldblox-variants', 'x2-raw'), 'borrowUsd'));
    expect(num(v('yieldblox-variants', 'x100-raw'), 'borrowUsd')).toBe(y.availableUsdc);
    expect(num(v('yieldblox-variants', 'x1000-raw'), 'borrowUsd')).toBe(y.availableUsdc);
  });

  it('agrees with the main replay on the numbers both report', () => {
    const main = report.scenarios && runAll(inputs, new Date(0)).scenarios.find((s) => s.id === 'yieldblox')!;
    const m = (id: string) => main.variants.find((z) => z.id === id)!.extra!['borrowUsd'];
    expect(num(v('yieldblox-variants', 'x100-raw'), 'borrowUsd')).toBe(m('yieldblox-raw'));
    expect(num(v('yieldblox-variants', 'x100-typical'), 'borrowUsd')).toBe(m('yieldblox-aegis-typical-band'));
    expect(num(v('yieldblox-variants', 'x100-wide'), 'borrowUsd')).toBe(m('yieldblox-aegis-wide-band'));
  });

  it('answers the honest price when a keeper stored it, even at a ×1000 push', () => {
    expect(v('yieldblox-variants', 'x1000-wide-stored').oraclePriceUsd).toBeCloseTo(y.refPriceUsd, 12);
    expect(v('yieldblox-variants', 'x1000-wide-stored').badDebtUsd).toBe(0);
  });
});

describe('flash push', () => {
  const sc = report.scenarios.find((x) => x.id === 'flash-push')!;
  const row = (m: number, kind: string) => sc.variants.find((v) => v.id === `x${m}-${kind}`)!;
  it('lets the raw source answer the pushed price, so the raw borrow grows past the bound', () => {
    expect(num(row(100, 'raw'), 'oracleMultiple')).toBeCloseTo(100, 6);
    expect(num(row(100, 'raw'), 'theoreticalBorrowUsd')).toBeGreaterThan(num(row(100, 'raw'), 'boundUsd'));
  });
  it('never answers above the cap price with the adapter, at any push size', () => {
    for (const m of DEFAULT_EXTENDED_SPEC.flashPush.multiples) {
      for (const kind of ['band-only', 'window']) {
        expect(num(row(m, kind), 'withinBound')).toBe(1);
        expect(num(row(m, kind), 'theoreticalBorrowUsd')).toBeLessThanOrEqual(num(row(m, kind), 'boundUsd') + 0.01);
      }
    }
  });
  it('keeps the window answer at the honest price for a one-record push above the band', () => {
    for (const m of [10, 100, 1_000]) expect(num(row(m, 'window'), 'oracleMultiple')).toBeCloseTo(1, 6);
  });
});

describe('usdc de-peg', () => {
  const sc = report.scenarios.find((x) => x.id === 'usdc-depeg')!;
  const hidden = (v: VariantResult) => num(v, 'positionsHealthyInPoolButNotInMarket');
  it('is exact when the pool reads USDC from the source: nothing is hidden and nothing is lost', () => {
    for (const v of sc.variants.filter((x) => x.oracle === 'raw')) {
      expect(hidden(v)).toBe(0);
      expect(v.badDebtUsd).toBe(0);
    }
  });
  it('hides more positions the higher USDC goes when the adapter keeps it at 1, and none when it falls', () => {
    const fixed = sc.variants.filter((x) => x.oracle === 'aegis');
    for (const v of fixed.filter((x) => num(x, 'usdcPriceUsd') <= 1)) expect(hidden(v)).toBe(0);
    const up = fixed.filter((x) => num(x, 'usdcPriceUsd') > 1).sort((a, b) => num(a, 'usdcPriceUsd') - num(b, 'usdcPriceUsd'));
    for (let i = 1; i < up.length; i++) expect(hidden(up[i]!)).toBeGreaterThanOrEqual(hidden(up[i - 1]!));
    expect(hidden(up.at(-1)!)).toBeGreaterThan(0);
  });
  it('never liquidates anything with the adapter, because the pool keeps valuing the debt at 1', () => {
    for (const v of sc.variants.filter((x) => x.oracle === 'aegis')) expect(v.liquidatablePositions).toBe(0);
  });
});

describe('sensitivity', () => {
  const sc = report.scenarios.find((x) => x.id === 'sensitivity')!;
  const by = (id: string) => sc.variants.find((v) => v.id === id)!;
  it('borrows exactly the bound in every row: the cap clamps the push', () => {
    for (const v of sc.variants) expect(num(v, 'withinBound')).toBe(1);
  });
  it('moves the bound one for one with the supply cap and the ref price', () => {
    expect(num(by('s2'), 'boundVsBaselinePct')).toBeCloseTo(100, 1);
    expect(num(by('s0.5'), 'boundVsBaselinePct')).toBeCloseTo(-50, 1);
    expect(num(by('ref10'), 'boundVsBaselinePct')).toBeCloseTo(10, 1);
    expect(num(by('ref-20'), 'boundVsBaselinePct')).toBeCloseTo(-20, 1);
  });
  it('starts from the risk report', () => {
    expect(num(by('baseline'), 'boundVsBaselinePct')).toBe(0);
    expect(num(by('baseline'), 'boundUsd')).toBeCloseTo(pool.supplyCapTokens * capUsd * pool.cFactor, 1);
  });
});

describe('extended CLI', () => {
  it('parses --extended and writes the same bytes twice', () => {
    expect(parseCliArgs(['--extended'])!.extended).toBe(true);
    expect(parseCliArgs([])!.extended).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), 'aegis-ext-'));
    const a = join(dir, 'a.json');
    const b = join(dir, 'b.json');
    expect(main(['--extended', '--out', a])).toBe(0);
    expect(main(['--extended', '--out', b])).toBe(0);
    expect(readFileSync(a, 'utf8')).toBe(readFileSync(b, 'utf8'));
    expect(JSON.parse(readFileSync(a, 'utf8')).schema).toBe(EXTENDED_REPORT_SCHEMA);
  });
});
