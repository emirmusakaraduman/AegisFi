import type { BlendPoolSnapshot, BlendReserveSnapshot } from '@aegisfi/analyzer';
import { describe, expect, it } from 'vitest';
import { loadRiskConfig, parseRiskConfig } from '../src/config.ts';
import { borrowGain, powerToDrain, scanPool, scanSummary, shortLabel, type ReserveMarket } from '../src/pool-scan.ts';
import { BLEND_MAINNET, collateralMarkets, resolvePool } from '../src/scan-run.ts';
import { makeCard } from './fixtures.ts';

const config = loadRiskConfig();
const NOW = 1_796_470_971;
const POOL = 'CCCCIQSDILITHMM7PBSLVDT5MISSY7R26MNZXCX4H7J5JQ5FPIYOGYFS';
const RWA = 'CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR';
const USDC = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75';
const XLM = 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA';
const E7 = 10_000_000n;
const tok = (x: number) => BigInt(Math.round(x * 1e7));

type ReserveOpts = Partial<Pick<BlendReserveSnapshot, 'name' | 'priceError'>> & {
  asset: string;
  c?: number;
  l?: number;
  maxUtil?: number;
  cap?: number;
  supply?: number;
  debt?: number;
  price?: number | null;
  age?: number;
  enabled?: boolean;
};

function reserve(o: ReserveOpts): BlendReserveSnapshot {
  return {
    asset: o.asset,
    name: o.name ?? null,
    config: { decimals: 7, cFactor: o.c ?? 0, lFactor: o.l ?? 0, util: 0.5, maxUtil: o.maxUtil ?? 0.9, supplyCap: tok(o.cap ?? 1e9), enabled: o.enabled ?? true },
    totalSupply: tok(o.supply ?? 0),
    totalLiabilities: tok(o.debt ?? 0),
    price: o.price === null ? null : { raw: tok(o.price ?? 1), timestamp: NOW - (o.age ?? 60) },
    priceError: o.priceError ?? null,
  };
}

/** RWA collateral (c 0.8, l 0) and USDC to borrow: 100,000 supplied, 10,000 borrowed, max_util 0.9 → 80,000 borrowable. */
function snapshot(o: { rwa?: ReserveOpts; status?: number; backstop?: BlendPoolSnapshot['backstop']; extra?: BlendReserveSnapshot[] } = {}): BlendPoolSnapshot {
  return {
    pool: POOL,
    ledger: { sequence: 1, timestamp: NOW },
    config: { oracle: 'CORACLE', status: o.status ?? 1, statusName: o.status === 3 ? 'on ice' : 'active', minCollateral: E7, bstopRate: 0.2, maxPositions: 6 },
    oracle: { decimals: 7, base: 'Other:USD', error: null },
    reserves: [
      reserve({ name: 'USTRY:GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC', c: 0.8, l: 0, cap: 1e9, supply: 0, ...o.rwa, asset: RWA }),
      reserve({ asset: USDC, name: 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN', c: 0.95, l: 1, maxUtil: 0.9, supply: 100_000, debt: 10_000 }),
      ...(o.extra ?? []),
    ],
    backstop: o.backstop === undefined ? { id: 'CBACKSTOP', tokens: tok(100_000), q4wShare: 0.05, tokenSpotPrice: 0.5, valueUsd: 50_000 } : o.backstop,
    backstopError: null,
  };
}

const dexCard = () => makeCard({ oracleKind: 'dex' });
const markets = (m: ReserveMarket) => new Map<string, ReserveMarket>([[RWA, m]]);
const codes = (r: ReturnType<typeof scanPool>) => r.findings.map((f) => `${f.severity}:${f.code}`);

describe('borrowGain', () => {
  it('borrows the highest l_factor first and charges amount / l_factor', () => {
    const b = [
      { asset: 'A', lFactor: 0.5, availableUsd: 1_000 },
      { asset: 'B', lFactor: 1, availableUsd: 500 },
    ];
    expect(borrowGain(400, b)).toBe(400);
    // 500 of B uses 500; the remaining 250 of power borrows 125 of A.
    expect(borrowGain(750, b)).toBe(625);
    expect(borrowGain(1e9, b)).toBe(1_500);
    expect(powerToDrain(b)).toBe(2_500);
  });
});

describe('scanPool', () => {
  it('finds a profitable pump against a thin DEX-priced collateral (the YieldBlox shape)', () => {
    const r = scanPool(snapshot(), config, { network: 'mainnet', markets: markets({ card: dexCard() }), now: new Date(NOW * 1000) });
    const rwa = r.reserves.find((x) => x.asset === RWA)!;
    expect(rwa.pump!.drainableUsd).toBeCloseTo(80_000, 6);
    const at100 = rwa.pump!.steps.find((s) => s.multiple === 100)!;
    // 80,000 / (100 × 1 × 0.8) = 1,000 tokens supplied.
    expect(at100).toMatchObject({ tokensUsed: 1_000, capBinds: false, cheapestVenue: expect.stringMatching(/^sdex:/) });
    expect(at100.gainUsd).toBeCloseTo(80_000, 6);
    // All 10,000 asks bought for 10,300 against a fair 1.005: 250 overpaid.
    expect(at100.manipulationCostUsd).toBeCloseTo(250, 6);
    // The 1,000 tokens are bought at the fair 1.005, not at the oracle's 1.
    expect(at100.collateralCostUsd).toBeCloseTo(1_005, 6);
    expect(at100.profitUsd).toBeCloseTo(80_000 - 1_005 - 250, 6);
    // At 1.25× the 80,000 tokens cost as much as they borrow; from 1.5× it pays.
    expect(rwa.pump!.breakEvenMultiple).toBe(1.5);
    expect(codes(r)).toEqual(expect.arrayContaining(['critical:PROFITABLE_PUMP', 'warning:DEX_FED_ORACLE', 'warning:SUPPLY_CAP_DOES_NOT_BIND']));
    expect(r.grade).toBe('F');
    expect(r.findings[0]!.message).toMatch(/^Pushing USTRY's price 1.5× already pays\. At /);
    expect(scanSummary(r)).toMatch(/USTRY: c 0.8, price 1, .*pays from 1.5×/);
  });

  it('says which venue the oracle must follow when its kind is unknown', () => {
    const r = scanPool(snapshot(), config, { network: 'mainnet', markets: markets({ card: makeCard({ oracleKind: 'unknown' }) }) });
    expect(r.findings.find((f) => f.code === 'PROFITABLE_PUMP')!.message).toMatch(/if the oracle follows sdex:.* \(oracle kind: unknown/);
  });

  it('does not cost Stellar venues for an aggregated oracle', () => {
    const r = scanPool(snapshot(), config, { network: 'mainnet', markets: markets({ card: makeCard({ oracleKind: 'aggregated' }) }) });
    const pump = r.reserves.find((x) => x.asset === RWA)!.pump!;
    expect(pump.steps.every((s) => s.manipulationCostUsd === null && s.profitUsd === null)).toBe(true);
    expect(codes(r)).not.toContain('critical:PROFITABLE_PUMP');
    expect(codes(r)).not.toContain('high:EXPOSURE_UNMEASURED');
    expect(r.grade).toBe('C');
  });

  it('flags a collateral without market data whose cap does not bind, and a deep market only as info', () => {
    const unmeasured = scanPool(snapshot(), config, { network: 'mainnet', markets: markets({ skipped: 'analysis failed: x' }) });
    expect(codes(unmeasured)).toContain('high:EXPOSURE_UNMEASURED');
    const deep = scanPool(snapshot(), config, { network: 'mainnet', markets: markets({ skipped: 'deep market (USTRY), not costed', deep: true }) });
    expect(codes(deep)).toContain('info:DEEP_MARKET_NOT_COSTED');
    expect(codes(deep)).not.toContain('high:EXPOSURE_UNMEASURED');
  });

  it('bounds the loss with an adapter only when the supply cap binds', () => {
    const r = scanPool(snapshot({ rwa: { asset: RWA, cap: 50_000 } }), config, { network: 'mainnet', markets: markets({ card: makeCard({ oracleKind: 'aggregated' }) }) });
    const pump = r.reserves.find((x) => x.asset === RWA)!.pump!;
    // 50,000 × 1 × (1 + 2%) × 0.8 = 40,800 of the 80,000.
    expect(pump.withAdapter).toEqual({ capBps: config.adapter.minCapBps, maxBorrowUsd: expect.closeTo(40_800, 6), supplyCapBinds: true });
    expect(codes(r)).toContain('info:ADAPTER_BOUND');
    // At 1.1× the cap room (50,000 tokens) is below the 90,909 tokens needed.
    expect(pump.steps[0]).toMatchObject({ multiple: 1.1, capBinds: true, tokensUsed: 50_000 });
  });

  it('reports missing, failed and stale prices', () => {
    const r = scanPool(
      snapshot({ extra: [reserve({ asset: XLM, name: 'native', c: 0.75, l: 0.75, price: null }), reserve({ asset: 'CEURC', name: 'EURC:G', price: 1.08, age: 90_000 })] }),
      config,
      { network: 'mainnet' },
    );
    expect(r.findings.filter((f) => f.severity === 'critical').map((f) => f.code)).toEqual(['PRICE_MISSING', 'PRICE_STALE']);
    expect(r.findings[0]!.message).toMatch(/oracle returns no price for XLM: Blend unwraps it/);
    const failed = scanPool(snapshot({ extra: [reserve({ asset: XLM, name: 'native', price: null, priceError: 'Simulation of x failed' })] }), config, { network: 'mainnet' });
    expect(failed.findings[0]!.message).toMatch(/lastprice for XLM failed \(Simulation of x failed\)/);
    const aging = scanPool(snapshot({ rwa: { asset: RWA, age: 7_200 } }), config, { network: 'mainnet' });
    expect(codes(aging)).toContain('warning:PRICE_AGING');
  });

  it('downgrades pump findings only for a frozen pool; on-ice can turn active by itself', () => {
    const ice = scanPool(snapshot({ status: 3 }), config, { network: 'mainnet', markets: markets({ card: dexCard() }) });
    expect(ice.status).toEqual({ code: 3, name: 'on ice', borrowingEnabled: false });
    expect(ice.findings.find((f) => f.code === 'PROFITABLE_PUMP')!.severity).toBe('critical');
    const r = scanPool(snapshot({ status: 5 }), config, { network: 'mainnet', markets: markets({ card: dexCard() }) });
    const pump = r.findings.find((f) => f.code === 'PROFITABLE_PUMP')!;
    expect(pump.severity).toBe('warning');
    expect(pump.message).toMatch(/borrowing is off while the pool is not active/);
    expect(codes(r)).toContain('warning:POOL_NOT_ACTIVE');
  });

  it('scores the backstop: empty, thin, queued, unknown', () => {
    const empty = scanPool(snapshot({ backstop: { id: 'CB', tokens: tok(3_944_127), q4wShare: 0.42, tokenSpotPrice: 0, valueUsd: 0 } }), config, { network: 'mainnet' });
    expect(codes(empty)).toEqual(expect.arrayContaining(['high:BACKSTOP_EMPTY', 'warning:BACKSTOP_QUEUED']));
    expect(empty.findings.find((f) => f.code === 'BACKSTOP_EMPTY')!.message).toMatch(/3,944,127 LP tokens at the backstop's own spot price of \$0/);
    // Borrowed 10,000: a $400 backstop covers 4%.
    const thin = scanPool(snapshot({ backstop: { id: 'CB', tokens: tok(800), q4wShare: 0, tokenSpotPrice: 0.5, valueUsd: 400 } }), { ...config, poolScan: { ...config.poolScan, backstopEmptyUsd: 100 } }, { network: 'mainnet' });
    expect(codes(thin)).toContain('warning:BACKSTOP_THIN');
    expect(codes(scanPool(snapshot({ backstop: null }), config, { network: 'mainnet' }))).toContain('info:BACKSTOP_UNKNOWN');
  });

  it('carries the card red lines and the oracle/market deviation', () => {
    const card = makeCard({ oracleKind: 'aggregated', clawback: true, oracle: 1.2 });
    card.redLines = [{ id: 'CLAWBACK_WITHOUT_ADAPTER', status: 'triggered', rule: 'r', detail: 'd' }];
    card.priceSource.deviationFromMarketPct = 19.4;
    const r = scanPool(snapshot(), config, { network: 'mainnet', markets: markets({ card }) });
    expect(codes(r)).toEqual(expect.arrayContaining(['warning:TOKEN_RED_LINES', 'warning:ORACLE_MARKET_DEVIATION']));
    expect(r.reserves.find((x) => x.asset === RWA)!.market).toMatchObject({ analyzed: true, triggeredRedLines: ['CLAWBACK_WITHOUT_ADAPTER'] });
  });

  it('is grade B (info only) for a pool with nothing to fear', () => {
    const r = scanPool(snapshot({ rwa: { asset: RWA, c: 0 } }), config, { network: 'testnet' });
    expect(r.grade).toBe('B');
    expect(r.findings.map((f) => f.code)).toEqual(['NOTHING_TO_BORROW']);
    expect(r.totals).toEqual({ suppliedUsd: 100_000, borrowedUsd: 10_000, availableToBorrowUsd: 80_000 });
  });
});

describe('scan-pool CLI helpers', () => {
  it('resolves pool names and addresses', () => {
    expect(resolvePool('mainnet', 'YieldBloxV2')).toEqual({ id: BLEND_MAINNET.pools['YieldBloxV2'], label: 'YieldBloxV2' });
    expect(resolvePool('mainnet', POOL)).toEqual({ id: POOL, label: 'YieldBloxV2' });
    expect(() => resolvePool('testnet', 'YieldBloxV2')).toThrow(/Unknown pool/);
  });

  it('analyzes collateral reserves only, skipping deep markets', async () => {
    const seen: string[] = [];
    const s = snapshot({ extra: [reserve({ asset: XLM, name: 'native', c: 0.75, l: 0.75 })] });
    const m = await collateralMarkets(s, config, 'mainnet', async (asset) => {
      seen.push(asset);
      return { skipped: 'test' };
    });
    // USDC (c 0.95) and XLM are deep on mainnet; only the RWA is analyzed.
    expect(seen).toEqual([RWA]);
    expect(m.get(XLM)).toEqual({ skipped: 'deep market (XLM), not costed', deep: true });
    expect(m.get(USDC)).toMatchObject({ deep: true });
  });

  it('labels assets briefly', () => {
    expect(shortLabel('native', XLM)).toBe('XLM');
    expect(shortLabel('USTRY:GCRY', RWA)).toBe('USTRY');
    expect(shortLabel(null, RWA)).toBe('CBLV4A…PNUR');
  });
});

describe('poolScan config', () => {
  it('requires ascending pump multiples', () => {
    const raw = JSON.parse(JSON.stringify(config));
    raw.poolScan.pumpMultiples = [2, 1.5];
    expect(() => parseRiskConfig(raw)).toThrow(/pumpMultiples must be ascending/);
  });
});
