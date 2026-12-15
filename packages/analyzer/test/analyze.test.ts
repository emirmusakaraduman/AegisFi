/**
 * End-to-end `analyzeToken` against mocked Horizon responses (routing fake fetch)
 * and a fake Soroban reader. The market numbers are explained in `ustryMarket()`.
 */
import { describe, expect, it } from 'vitest';
import { analyzeToken, type AnalyzeOptions } from '../src/analyze.ts';
import { InputError, type AnalyzerInput } from '../src/asset.ts';
import { networkConfig } from '../src/config.ts';
import { HorizonClient } from '../src/horizon.ts';
import type { PlannedSetup } from '../src/risk-card.ts';
import { RISK_CARD_SCHEMA_VERSION } from '../src/risk-card.ts';
import {
  FOO,
  HORIZON,
  HOUR_MS,
  NOW,
  NOW_MS,
  USDC,
  USTRY,
  USTRY_ISSUER,
  USTRY_SAC,
  USTRY_SAC_ADMIN,
  USDC_SAC,
  WASM_HASH,
  DISTRIBUTION,
  holder,
  fakeFetch,
  fakeSoroban,
  flags,
  issuerAccount,
  marketRoute,
  oracleQuote,
  testContract,
  ustryMarket,
  withoutSac,
  type FakeSorobanOptions,
  type MarketFixture,
} from './fixtures.ts';

const NET = { ...networkConfig('mainnet', {}), horizonUrl: HORIZON };
const USTRY_INPUT: AnalyzerInput = { kind: 'classic', asset: { kind: 'credit', code: 'USTRY', issuer: USTRY_ISSUER } };

function setup(market: MarketFixture = ustryMarket(), soroban: FakeSorobanOptions | null = {}) {
  const f = fakeFetch(marketRoute(market));
  const reader = soroban === null ? null : fakeSoroban(soroban);
  const run = (input: AnalyzerInput = USTRY_INPUT, opts: Partial<AnalyzeOptions> = {}) =>
    analyzeToken(input, { network: NET, now: NOW, assetClass: 'tokenized_treasury', ...opts }, { horizon: new HorizonClient(HORIZON, f.fetch), soroban: reader });
  return { run, calls: f.calls, reader };
}

const withSetup = (p: Partial<PlannedSetup>): Partial<AnalyzeOptions> => ({ plannedSetup: p });

describe('analyzeToken: classic SAC token (synthetic USTRY market)', () => {
  it('identifies the token, the SAC and its contract admin', async () => {
    const { run, reader } = setup();
    const card = await run();
    expect(card.schemaVersion).toBe(RISK_CARD_SCHEMA_VERSION);
    expect(card.generatedAt).toBe(NOW.toISOString());
    expect(card.network).toBe('mainnet');
    expect(card.input).toBe(USTRY);
    expect(card.assetClass).toEqual({ value: 'tokenized_treasury', source: 'manual' });
    expect(card.token).toEqual({
      type: 'classic_sac',
      asset: USTRY,
      code: 'USTRY',
      issuer: USTRY_ISSUER,
      contractId: USTRY_SAC,
      sac: {
        derivedAddress: USTRY_SAC,
        deployed: true,
        matchesInput: null,
        admin: USTRY_SAC_ADMIN,
        adminIsIssuer: false,
        adminIsContract: true,
        adminKeysForMedium: null,
      },
      wasmHash: null,
      decimals: 7,
      name: USTRY,
      symbol: 'USTRY',
      sameCodeOtherIssuers: 1,
      largestIssuerForCode: true,
    });
    expect(reader!.getContractInstance).toHaveBeenCalledWith(USTRY_SAC);
  });

  it('reports issuer flags, powers, signers and supply', async () => {
    const card = await setup().run();
    expect(card.issuer).toEqual({
      accountId: USTRY_ISSUER,
      homeDomain: 'issuer.example',
      flags: { authRequired: false, authRevocable: true, authClawbackEnabled: true, authImmutable: false },
      powers: { requiresAuthorization: false, canFreeze: true, canClawback: true, flagsLocked: false },
      masterKeyWeight: 1,
      signerCount: 2,
      thresholds: { low: 1, medium: 2, high: 2 },
      control: { keysForLow: 1, keysForMedium: 2, keysForHigh: 2 },
    });
    expect(card.supply).toMatchObject({ circulating: 120000, holders: { authorized: 500 }, inContracts: 5000, liquidityPoolCount: 3 });
    // 120,000 + 10 (maintain liabilities) + 2,010 pools + 5,000 contracts.
    expect(card.supply!.totalOutstanding).toBeCloseTo(127_020, 9);
    expect(card.supply!.contractShare).toBeCloseTo(5000 / 127_020, 12);
    const c = card.supply!.concentration!;
    // Balances of the same code from another issuer are ignored; zero balances dropped.
    expect(c).toMatchObject({ scannedAccounts: 4, complete: true });
    expect(c.topHolders.map((h) => [h.account, h.balance])).toEqual([
      [DISTRIBUTION, 60000],
      [expect.any(String), 40000],
      [expect.any(String), 20010],
    ]);
    expect(c.top1Share).toBeCloseTo(60000 / 127_020, 12);
    expect(c.top10Share).toBeCloseTo(120_010 / 127_020, 12);
    // No fetch for SEP-1 in tests: skipped and said so.
    expect(card.sep1).toMatchObject({ status: 'skipped', homeDomain: 'issuer.example' });
    expect(card.limitations).toContain("The issuer's stellar.toml (SEP-1) was not read.");
  });

  it('warns about a dominant holder and skips the scan for too many trustlines', async () => {
    const m = ustryMarket();
    m.holders = [holder(DISTRIBUTION, '110000.0000000'), holder(testContract(1).replace(/^C/, 'G'), '10010.0000000')];
    const card = await setup(m).run();
    expect(card.supply!.concentration!.top1Share).toBeCloseTo(110000 / 127_020, 12);
    expect(card.warnings.map((w) => w.code)).toContain('HOLDER_CONCENTRATION');
    const many = await setup(ustryMarket()).run(USTRY_INPUT, { thresholds: { maxHolderScanAccounts: 100 } });
    expect(many.supply!.concentration).toBeNull();
    expect(many.limitations.join(' ')).toMatch(/503 trustlines exceed the scan limit of 100/);
  });

  it('adds Soroswap pairs to the AMM pools and the depth', async () => {
    const soroswap = { [`${USTRY_SAC}|${USDC_SAC}`]: { pair: testContract(7), reserveA: 5_000_000_000n, reserveB: 5_400_000_000n } };
    const card = await setup(ustryMarket(), { soroswap }).run();
    const pool = card.markets.amm.pools.find((p) => p.protocol === 'soroswap')!;
    expect(pool).toMatchObject({ id: `soroswap:${testContract(7)}`, feeBp: 30, counter: USDC, tokenReserve: 500, counterReserve: 540, counterUsd: 1, totalShares: null, trustlines: null });
    expect(card.markets.amm.totalPools).toBe(4);
    const band5 = card.markets.summary.bidDepthUsd.find((b) => b.bandPct === 5)!;
    expect(band5.ammUsd).toBeCloseTo((1085 + 2700 * 0.4 + 540) * (1 - Math.sqrt(0.95)), 6);
    // A failing read is an info finding, not a failed analysis.
    const failed = await setup(ustryMarket(), { soroswap: { [`${USTRY_SAC}|${USDC_SAC}`]: new Error('rpc down') } }).run();
    expect(failed.warnings.find((w) => w.code === 'SOROSWAP_READ_FAILED')?.message).toMatch(/rpc down/);
  });

  it('adds Aquarius constant-product pools and names the others', async () => {
    const aquarius = {
      [`${USTRY_SAC}|${USDC_SAC}`]: [
        { pool: testContract(11), poolType: 'constant_product', feeBp: 30, reserveA: 10_000_000_000n, reserveB: 10_800_000_000n },
        { pool: testContract(12), poolType: 'stable', feeBp: 4, reserveA: 1_000_000_000n, reserveB: 1_000_000_000n },
      ],
    };
    const card = await setup(ustryMarket(), { aquarius }).run();
    const pool = card.markets.amm.pools.find((p) => p.protocol === 'aquarius')!;
    expect(pool).toMatchObject({ id: `aquarius:${testContract(11)}`, feeBp: 30, counter: USDC, tokenReserve: 1000, counterReserve: 1080, counterUsd: 1, tvlUsd: 2160 });
    expect(card.markets.amm.pools.filter((p) => p.protocol === 'aquarius')).toHaveLength(1);
    expect(card.markets.amm.totalPools).toBe(4);
    expect(card.limitations.join(' ')).toMatch(new RegExp(`Aquarius stable pool ${testContract(12)} .* is not modelled`));
    expect(card.limitations.join(' ')).toMatch(/Soroban AMM pools \(Soroswap, Aquarius\) are read at their current reserves/);
    const band5 = card.markets.summary.bidDepthUsd.find((b) => b.bandPct === 5)!;
    expect(band5.ammUsd).toBeCloseTo((1085 + 2700 * 0.4 + 1080) * (1 - Math.sqrt(0.95)), 6);
    const failed = await setup(ustryMarket(), { aquarius: { [`${USTRY_SAC}|${USDC_SAC}`]: new Error('router down') } }).run();
    expect(failed.warnings.find((w) => w.code === 'AQUARIUS_READ_FAILED')?.message).toMatch(/router down/);
  });

  it('measures SDEX pairs, AMMs and 7-day volume in USD', async () => {
    const card = await setup().run();
    const m = card.markets;
    expect(m.window).toEqual({ startMs: NOW_MS - 168 * HOUR_MS, endMs: NOW_MS, resolutionMs: HOUR_MS });
    expect(m.pairs.map((p) => [p.quote, p.quoteUsd])).toEqual([
      [USDC, 1],
      ['native', expect.closeTo(0.4, 12)],
    ]);

    const s = m.summary;
    expect(s.midPriceUsd).toBeCloseTo(1.085, 12);
    expect(s.midPriceSource).toBe(`sdex:${USDC}`);
    expect(s.bestBidUsd).toBe(1.08);
    expect(s.bestAskUsd).toBe(1.09);
    expect(s.spreadPct).toBeCloseTo((0.01 / 1.085) * 100, 10);

    // 5% below each pair's mid: USDC bid 1.08 (10,800 USDC) + XLM bid at 2.5 (250 XLM × 0.4)
    // + AMMs: (1085 USDC + 2700 XLM × 0.4) × (1 − √0.95).
    const band5 = s.bidDepthUsd.find((b) => b.bandPct === 5)!;
    const ammFactor = 1 - Math.sqrt(0.95);
    expect(band5.sdexUsd).toBeCloseTo(10800 + 100, 6);
    expect(band5.ammUsd).toBeCloseTo((1085 + 2700 * 0.4) * ammFactor, 6);
    expect(band5.totalUsd).toBeCloseTo(band5.sdexUsd + band5.ammUsd, 9);
    expect(band5.lowerBound).toBe(false);

    // Raw levels and hourly bars are kept per pair (schema 1.1.0).
    expect(m.pairs[0]!.levels.bids).toEqual([
      { price: 1.08, amount: 10000 },
      { price: 1, amount: 50000 },
    ]);
    expect(m.pairs[0]!.levels.asks.map((l) => l.price)).toEqual([1.09, 1.2]);
    expect(m.pairs[0]!.hourly.map((b) => b.t)).toEqual([NOW_MS - 3 * HOUR_MS, NOW_MS - HOUR_MS]);
    // Two USD-pair buckets = one return: below the default minimum of 24.
    expect(s.volatility).toBeNull();
    expect(card.limitations.some((l) => l.startsWith('No volatility estimate'))).toBe(true);

    expect(s.volume7dUsd).toBeCloseTo(162 + 25 * 0.4, 9);
    expect(s.volume7dToken).toBe(160);
    expect(s.tradeCount7d).toBe(6);

    // The FOO pool has no USD price: counted, listed last, not in TVL.
    expect(m.amm.totalPools).toBe(3);
    expect(m.amm.pools.map((p) => [p.counter, p.tvlUsd])).toEqual([
      [USDC, 2170],
      ['native', expect.closeTo(2160, 9)],
      [FOO, null],
    ]);
    expect(s.ammTvlUsd).toBeCloseTo(4330, 9);
  });

  it('estimates volatility from the USD pair only', async () => {
    const card = await setup().run(USTRY_INPUT, { thresholds: { minVolatilityReturns: 1 } });
    // USD pair: VWAP 1.08 at -3 h and 1.08 at -1 h, so one flat return over 2 hours.
    expect(card.markets.summary.volatility).toMatchObject({ quote: USDC, buckets: 2, returns: 1, hoursCovered: 2, dailyStdDevPct: 0 });
    expect(card.limitations.some((l) => l.startsWith('No volatility estimate'))).toBe(false);
  });

  it('asks Horizon for the right books and the 7-day window', async () => {
    const { run, calls } = setup();
    await run();
    const books = calls.filter((u) => u.pathname === '/order_book').map((u) => `${u.searchParams.get('selling_asset_code') ?? 'native'}/${u.searchParams.get('buying_asset_code') ?? 'native'}@${u.searchParams.get('limit')}`);
    expect(books.sort()).toEqual(['USTRY/USDC@200', 'USTRY/native@200', 'native/USDC@20']);
    const aggs = calls.filter((u) => u.pathname === '/trade_aggregations');
    expect(aggs).toHaveLength(2);
    for (const u of aggs) {
      expect(u.searchParams.get('start_time')).toBe(String(NOW_MS - 168 * HOUR_MS));
      expect(u.searchParams.get('end_time')).toBe(String(NOW_MS));
      expect(u.searchParams.get('resolution')).toBe('3600000');
    }
    expect(calls.find((u) => u.pathname === '/liquidity_pools')!.searchParams.get('reserves')).toBe(USTRY);
  });

  it('probes the Reflector oracle with the SAC address and compares it to the market', async () => {
    const { run, reader } = setup();
    const card = await run();
    expect(reader!.readOracleLastPrice).toHaveBeenCalledWith(NET.defaultOracle, USTRY_SAC);
    expect(card.priceSource).toMatchObject({ oracle: NET.defaultOracle, kind: 'dex', kindSource: 'known', checked: true, error: null, priceUsd: 1.08, ageSecs: 120 });
    expect(card.priceSource.deviationFromMarketPct).toBeCloseTo(((1.08 - 1.085) / 1.085) * 100, 9);
    expect(card.sources).toEqual({ horizon: HORIZON, rpc: NET.rpcUrl, oracle: NET.defaultOracle });
  });

  it('flags thin depth, low volume, freeze and clawback; verdict needs the adapter decision', async () => {
    const card = await setup().run();
    expect(card.liquidation.level).toBe('warning');
    expect(card.liquidation.findings.map((f) => f.code)).toEqual(['THIN_DEPTH', 'LOW_VOLUME', 'ISSUER_CAN_FREEZE', 'ISSUER_CAN_CLAWBACK']);
    expect(card.warnings.map((w) => w.code)).toEqual(['SAC_ADMIN_NOT_ISSUER', 'LOOKALIKE_CODES', 'NO_REFERENCE_NAV', 'ISSUER_SINGLE_KEY']);
    expect(card.redLines.map((r) => `${r.id}=${r.status}`)).toEqual([
      'CLAWBACK_WITHOUT_ADAPTER=needs_input',
      // Reflector's DEX feed cannot be its own reference (audit fix): NAV needed.
      'NO_PRICE_SOURCE_OR_NAV=needs_input',
      'PERMISSIONED_WITHOUT_LIQUIDATOR_AUTH=clear',
      'UNREVIEWED_CUSTOM_CONTRACT=clear',
    ]);
    expect(card.verdict.status).toBe('NEEDS_INPUT');
  });

  it('the planned setup decides the verdict', async () => {
    const { run } = setup();
    const withAdapter = await run(USTRY_INPUT, withSetup({ usesAegisAdapter: true, referenceNavUsd: 1.08 }));
    expect(withAdapter.verdict.status).toBe('ELIGIBLE_WITH_CONDITIONS');
    expect(withAdapter.warnings.map((w) => w.code)).not.toContain('NO_REFERENCE_NAV');
    expect(withAdapter.plannedSetup).toEqual({
      usesAegisAdapter: true,
      liquidatorAuthorizationPlanned: null,
      customContractReviewed: null,
      referenceNavUsd: 1.08,
    });
    const withoutAdapter = await run(USTRY_INPUT, withSetup({ usesAegisAdapter: false }));
    expect(withoutAdapter.verdict.status).toBe('NOT_ELIGIBLE');
    expect(withoutAdapter.verdict.reasons[0]).toMatch(/^CLAWBACK_WITHOUT_ADAPTER/);
  });

  it('an AUTH_REQUIRED issuer needs a liquidator authorization plan', async () => {
    const market = ustryMarket();
    market.account = issuerAccount(flags({ auth_required: true }));
    const card = await setup(market).run(USTRY_INPUT, withSetup({ usesAegisAdapter: true, liquidatorAuthorizationPlanned: false }));
    expect(card.liquidation.findings.map((f) => f.code)).toContain('AUTHORIZATION_REQUIRED');
    expect(card.redLines.find((r) => r.id === 'PERMISSIONED_WITHOUT_LIQUIDATOR_AUTH')!.status).toBe('triggered');
    expect(card.verdict.status).toBe('NOT_ELIGIBLE');
  });

  it('blocks when the oracle price is older than 24 h', async () => {
    const card = await setup(ustryMarket(), { quote: oracleQuote(1.08, 90_000) }).run(USTRY_INPUT, withSetup({ usesAegisAdapter: true }));
    expect(card.liquidation.level).toBe('blocked');
    expect(card.liquidation.findings.map((f) => f.code)).toContain('ORACLE_TOO_OLD_FOR_BLEND');
    expect(card.verdict.status).toBe('NOT_ELIGIBLE');
  });

  it('flags an oracle timestamp ahead of the ledger end to end (not clamped to age 0)', async () => {
    const card = await setup(ustryMarket(), { quote: oracleQuote(1.08, -3_600) }).run(USTRY_INPUT, withSetup({ usesAegisAdapter: true }));
    expect(card.priceSource.ageSecs).toBe(-3_600);
    expect(card.liquidation.findings.map((f) => f.code)).toContain('ORACLE_TIMESTAMP_IN_FUTURE');
  });

  it('an oracle error is recorded; a reference NAV still clears the price red line', async () => {
    const { run } = setup(ustryMarket(), { quote: new Error('HostError: Error(Contract, #1)') });
    const noNav = await run(USTRY_INPUT, withSetup({ usesAegisAdapter: true }));
    expect(noNav.priceSource).toMatchObject({ checked: true, quote: null, error: 'HostError: Error(Contract, #1)' });
    expect(noNav.redLines[1]!.status).toBe('triggered');
    const nav = await run(USTRY_INPUT, withSetup({ usesAegisAdapter: true, referenceNavUsd: 1.08 }));
    expect(nav.redLines[1]!.status).toBe('clear');
  });

  it('a quote with no USD price is excluded from USD totals and reported', async () => {
    const market = ustryMarket();
    delete market.books[`native|${USDC}`];
    const card = await setup(market).run();
    expect(card.markets.pairs[1]!.quoteUsd).toBeNull();
    expect(card.markets.summary.volume7dUsd).toBeCloseTo(162, 9);
    expect(card.warnings.map((w) => w.code)).toContain('QUOTE_USD_UNKNOWN');
  });
});

describe('analyzeToken: other inputs', () => {
  it('a SAC address as input resolves to the classic asset and checks the address', async () => {
    const { run, reader } = setup();
    const card = await run({ kind: 'contract', contractId: USTRY_SAC });
    expect(card.input).toBe(USTRY_SAC);
    expect(card.token.type).toBe('classic_sac');
    expect(card.token.asset).toBe(USTRY);
    expect(card.token.sac?.matchesInput).toBe(true);
    expect(reader!.getContractInstance).toHaveBeenCalledTimes(1);
  });

  it('a classic asset without a deployed SAC, analysed without RPC', async () => {
    const market = ustryMarket();
    market.asset = withoutSac(market.asset!);
    const card = await setup(market, null).run();
    expect(card.token.type).toBe('classic_without_sac');
    expect(card.token.sac).toMatchObject({ derivedAddress: USTRY_SAC, deployed: false, admin: null, adminIsIssuer: null });
    expect(card.warnings.map((w) => w.code)).toContain('SAC_NOT_DEPLOYED');
    expect(card.warnings.map((w) => w.code)).not.toContain('SAC_ADMIN_UNKNOWN');
    expect(card.priceSource.checked).toBe(false);
    expect(card.redLines[1]!.status).toBe('needs_input');
    expect(card.sources.rpc).toBeNull();
    expect(card.limitations.some((l) => l.startsWith('No Soroban RPC'))).toBe(true);
  });

  it('a custom Soroban token: no Horizon calls, unreviewed contract red line', async () => {
    const contractId = testContract(9);
    const { run, calls, reader } = setup(ustryMarket(), {
      instances: { [contractId]: { executable: 'wasm', wasmHash: WASM_HASH, metadata: { decimals: null, name: null, symbol: null } } },
      metadata: { decimals: 6, name: 'Custom RWA', symbol: 'CRWA' },
      quote: null,
    });
    const card = await run({ kind: 'contract', contractId });
    expect(calls).toHaveLength(0);
    expect(card.token).toMatchObject({ type: 'soroban_custom', contractId, wasmHash: WASM_HASH, decimals: 6, symbol: 'CRWA', sac: null });
    expect(card.issuer).toBeNull();
    expect(reader!.readOracleLastPrice).toHaveBeenCalledWith(NET.defaultOracle, contractId);
    expect(card.liquidation.findings.map((f) => f.code)).toEqual(['MARKET_NOT_COVERED', 'NO_ORACLE_PRICE']);
    expect(card.redLines.find((r) => r.id === 'UNREVIEWED_CUSTOM_CONTRACT')!.status).toBe('triggered');
    expect(card.verdict.status).toBe('NOT_ELIGIBLE');
    expect(card.sep1).toBeNull();
  });

  it('a custom Soroban token with a Soroswap pool: measured from the pool', async () => {
    const contractId = testContract(9);
    // 6 decimals: 2,000 CRWA against 2,100 USDC.
    const soroswap = { [`${contractId}|${USDC_SAC}`]: { pair: testContract(8), reserveA: 2_000_000_000n, reserveB: 21_000_000_000n } };
    const { run, calls } = setup(ustryMarket(), {
      instances: { [contractId]: { executable: 'wasm', wasmHash: WASM_HASH, metadata: { decimals: 6, name: 'Custom RWA', symbol: 'CRWA' } } },
      quote: null,
      soroswap,
    });
    const card = await run({ kind: 'contract', contractId });
    expect(calls.length).toBeGreaterThan(0); // quote USD prices from Horizon
    expect(card.markets.amm.pools).toEqual([expect.objectContaining({ protocol: 'soroswap', tokenReserve: 2000, counterReserve: 2100, counterUsd: 1 })]);
    expect(card.markets.summary).toMatchObject({ midPriceSource: `amm:soroswap:${testContract(8)}` });
    expect(card.markets.summary.midPriceUsd).toBeCloseTo(1.05, 12);
    expect(card.liquidation.findings.map((f) => f.code)).not.toContain('MARKET_NOT_COVERED');
  });

  it('skips the oracle when asked (oracle: null)', async () => {
    const { run, reader } = setup();
    const card = await run(USTRY_INPUT, { oracle: null });
    expect(reader!.readOracleLastPrice).not.toHaveBeenCalled();
    expect(card.priceSource).toMatchObject({ oracle: null, checked: false });
  });

  it('rejects unknown assets, unknown contracts, the XLM SAC, and contract input without RPC', async () => {
    const market = ustryMarket();
    market.asset = null;
    await expect(setup(market).run()).rejects.toThrow(InputError);

    const unknown = testContract(10);
    await expect(setup().run({ kind: 'contract', contractId: unknown })).rejects.toThrow(/No contract/);

    const xlmSac = testContract(11);
    const xlm = setup(ustryMarket(), {
      instances: { [xlmSac]: { executable: 'stellar_asset', asset: { kind: 'native' }, admin: null, metadata: { decimals: 7, name: 'native', symbol: 'native' } } },
    });
    await expect(xlm.run({ kind: 'contract', contractId: xlmSac })).rejects.toThrow(/native XLM/);

    await expect(setup(ustryMarket(), null).run({ kind: 'contract', contractId: USTRY_SAC })).rejects.toThrow(/Soroban RPC/);
  });

  it('a missing issuer account surfaces as a Horizon 404', async () => {
    const market = ustryMarket();
    market.account = null;
    await expect(setup(market).run()).rejects.toThrow(/Horizon 404/);
  });
});

describe('ORACLE_RESOLUTION_UNKNOWN', () => {
  it('is a warning on the card when the oracle has no resolution, and absent when it has one', async () => {
    const q = { ...oracleQuote(1.08, 120), resolution: null };
    const card = await setup(ustryMarket(), { quote: q }).run(USTRY_INPUT, withSetup({ usesAegisAdapter: true }));
    expect(card.warnings.find((w) => w.code === 'ORACLE_RESOLUTION_UNKNOWN')).toMatchObject({ severity: 'warning' });
    const ok = await setup(ustryMarket(), { quote: oracleQuote(1.08, 120) }).run(USTRY_INPUT, withSetup({ usesAegisAdapter: true }));
    expect(ok.warnings.map((w) => w.code)).not.toContain('ORACLE_RESOLUTION_UNKNOWN');
  });
});
