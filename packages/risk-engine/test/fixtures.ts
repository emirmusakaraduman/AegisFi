import type { OracleKind, RiskCard } from '@aegisfi/analyzer';

export const USDC = 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

export interface CardOptions {
  freeze?: boolean;
  clawback?: boolean;
  /** AUTH_IMMUTABLE (flags locked). Default true: an unlocked issuer can turn on freeze later. */
  locked?: boolean;
  authRequired?: boolean;
  type?: 'classic_sac' | 'soroban_custom';
  usesAdapter?: boolean | null;
  /** Reference NAV; defaults to 1.00 (the class needs one). null = none given. */
  nav?: number | null;
  oracleKind?: OracleKind;
  dailyVolPct?: number | null;
  /** Card 1.4.0 sample-quality fields; absent = an older card. */
  volQuality?: { dailyStdDevUpperPct: number; excessKurtosis: number | null; tradedHourShare: number };
  oracle?: number | null;
  bids?: [number, number][];
  asks?: [number, number][];
  xlmBook?: { bids: [number, number][]; asks: [number, number][] };
  amm?: { tokenReserve: number; counterReserve: number; counterUsd: number; feeBp?: number } | null;
  liquidationLevel?: 'ok' | 'warning' | 'blocked';
  decimals?: number | null;
  /** 7-day traded volume in tokens (USD at 1:1) and trade count. Default 1,000,000 and 1,000. */
  volume7d?: { tokens: number; trades: number };
}

const lv = (l: [number, number][]) => l.map(([price, amount]) => ({ price, amount }));

/**
 * A small synthetic token. USD pair: bids 1.00 × 10,000 and 0.98 × 10,000,
 * asks 1.01 × 5,000 and 1.05 × 5,000 (mid 1.005). Oracle 1.00 (aggregated),
 * 14 decimals, 300 s. Reference NAV 1.00.
 */
export function makeCard(o: CardOptions = {}): RiskCard {
  const nav = o.nav === undefined ? 1.0 : o.nav;
  const bids = o.bids ?? [
    [1.0, 10_000],
    [0.98, 10_000],
  ];
  const asks = o.asks ?? [
    [1.01, 5_000],
    [1.05, 5_000],
  ];
  const bestBid = bids[0]?.[0] ?? null;
  const bestAsk = asks[0]?.[0] ?? null;
  const mid = bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null;
  const spreadPct = mid !== null ? ((bestAsk! - bestBid!) / mid) * 100 : null;
  const custom = o.type === 'soroban_custom';
  const oracle = o.oracle === undefined ? 1.0 : o.oracle;
  const pairs: unknown[] = [
    {
      quote: USDC,
      quoteUsd: 1,
      orderBook: { bestBid, bestAsk, mid, spreadPct, bidsTruncated: false, asksTruncated: false },
      levels: { bids: lv(bids), asks: lv(asks) },
      volume7d: {},
      hourly: [],
    },
  ];
  if (o.xlmBook) {
    pairs.push({
      quote: 'native',
      quoteUsd: 0.1,
      orderBook: { bidsTruncated: false, asksTruncated: false },
      levels: { bids: lv(o.xlmBook.bids), asks: lv(o.xlmBook.asks) },
      volume7d: {},
      hourly: [],
    });
  }
  const card = {
    schemaVersion: '1.2.0',
    generatedAt: '2026-12-04T12:00:00.000Z',
    network: 'testnet',
    input: 'RWA:GTEST',
    token: {
      type: o.type ?? 'classic_sac',
      asset: custom ? null : 'RWA:GTEST',
      code: custom ? null : 'RWA',
      issuer: custom ? null : 'GTEST',
      contractId: 'CTEST',
      sac: null,
      wasmHash: custom ? 'ab'.repeat(32) : null,
      decimals: o.decimals === undefined ? 7 : o.decimals,
      name: 'RWA',
      symbol: 'RWA',
      sameCodeOtherIssuers: 0,
      largestIssuerForCode: true,
    },
    issuer: custom
      ? null
      : {
          accountId: 'GTEST',
          homeDomain: null,
          flags: { authRequired: o.authRequired ?? false, authRevocable: o.freeze ?? false, authClawbackEnabled: o.clawback ?? false, authImmutable: o.locked ?? true },
          powers: { requiresAuthorization: o.authRequired ?? false, canFreeze: o.freeze ?? false, canClawback: o.clawback ?? false, flagsLocked: o.locked ?? true },
          masterKeyWeight: 0,
          signerCount: 1,
          thresholds: { low: 1, medium: 1, high: 1 },
        },
    supply: null,
    assetClass: { value: 'tokenized_treasury', source: 'manual' },
    plannedSetup: {
      usesAegisAdapter: o.usesAdapter === undefined ? true : o.usesAdapter,
      liquidatorAuthorizationPlanned: null,
      customContractReviewed: null,
      referenceNavUsd: nav,
    },
    markets: {
      window: { startMs: 0, endMs: 0, resolutionMs: 3_600_000 },
      pairs,
      amm: {
        totalPools: o.amm ? 1 : 0,
        shownPools: o.amm ? 1 : 0,
        pools: o.amm
          ? [
              {
                id: 'pool1',
                feeBp: o.amm.feeBp ?? 30,
                counter: USDC,
                tokenReserve: o.amm.tokenReserve,
                counterReserve: o.amm.counterReserve,
                spotPrice: o.amm.counterReserve / o.amm.tokenReserve,
                totalShares: 1,
                trustlines: 1,
                counterUsd: o.amm.counterUsd,
                tvlUsd: 2 * o.amm.counterReserve * o.amm.counterUsd,
              },
            ]
          : [],
      },
      summary: {
        midPriceUsd: mid,
        midPriceSource: `sdex:${USDC}`,
        bestBidUsd: bestBid,
        bestAskUsd: bestAsk,
        spreadPct,
        bidDepthUsd: [],
        askDepthUsd: [],
        volume7dUsd: o.volume7d?.tokens ?? 1_000_000,
        volume7dToken: o.volume7d?.tokens ?? 1_000_000,
        tradeCount7d: o.volume7d?.trades ?? 1000,
        ammTvlUsd: 0,
        volatility:
          o.dailyVolPct === null
            ? null
            : {
                quote: USDC,
                method: 'test',
                buckets: 168,
                returns: 167,
                hoursCovered: 167,
                hourlyStdDevPct: 0,
                dailyStdDevPct: o.dailyVolPct ?? 1,
                ...(o.volQuality ? { ...o.volQuality, upperConfidence: 0.95 } : {}),
              },
      },
    },
    priceSource: {
      oracle: oracle === null ? null : 'CORACLE',
      kind: oracle === null ? 'unknown' : (o.oracleKind ?? 'aggregated'),
      kindSource: oracle === null ? 'none' : 'declared',
      checked: oracle !== null,
      error: null,
      quote: oracle === null ? null : { oracle: 'CORACLE', base: 'Other:USD', decimals: 14, resolution: 300, rawPrice: '0', price: oracle, timestamp: 0 },
      priceUsd: oracle,
      ageSecs: oracle === null ? null : 60,
      deviationFromMarketPct: null,
      referenceNavUsd: nav,
    },
    liquidation: {
      level: o.liquidationLevel ?? 'ok',
      findings: o.liquidationLevel === 'blocked' ? [{ code: 'NO_MARKET', severity: 'blocking', message: 'no market' }] : [],
    },
    redLines: [],
    warnings: [],
    verdict: { status: 'ELIGIBLE_WITH_CONDITIONS', summary: '', reasons: [] },
    assumptions: [],
    limitations: [],
    sources: { horizon: '', rpc: null, oracle: null },
  };
  return card as unknown as RiskCard;
}
