/**
 * Shared test fixtures: Horizon responses (realistic shapes, synthetic numbers),
 * a routing fake `fetch`, and a fake SorobanReader. No test touches the network.
 */
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { vi } from 'vitest';
import { REFLECTOR_DEX_MAINNET } from '../src/config.ts';
import type {
  FetchLike,
  FetchResponseLike,
  HorizonAccount,
  HorizonAssetRecord,
  HorizonFlags,
  HorizonHolderRecord,
  HorizonLiquidityPool,
  HorizonOrderBook,
  HorizonPriceLevel,
  HorizonTradeAggregation,
} from '../src/horizon.ts';
import { parseInstanceJson, type AquariusPool, type ContractInstance, type OracleQuote, type SorobanReader, type SoroswapPair, type TokenMetadata } from '../src/soroban.ts';

export const HORIZON = 'https://horizon.example';
export const NOW = new Date('2026-12-04T12:00:00Z');
export const NOW_MS = NOW.getTime();
export const HOUR_MS = 3_600_000;

// Real mainnet identifiers (public data), so SAC derivation can be checked exactly.
export const USTRY_ISSUER = 'GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC';
export const USTRY = `USTRY:${USTRY_ISSUER}`;
export const USTRY_SAC = 'CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR';
export const USTRY_SAC_ADMIN = 'CDK6R5M46U5ZRCLCOGFJ2V3KG34OXB5LAROWQIPOU6A5IYCTGA6VCXQ6';
export const USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
export const USDC = `USDC:${USDC_ISSUER}`;
export const USDC_SAC = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75';
export const WASM_HASH = 'fb3b52caecc69149fa8e7b5b7f031bbdf1feae5df01987eb1643cc58e896d323';

/** Deterministic synthetic keys. */
export function testAccount(n: number): string {
  return Keypair.fromRawEd25519Seed(Buffer.alloc(32, n)).publicKey();
}
export function testContract(n: number): string {
  return StrKey.encodeContract(Buffer.alloc(32, n));
}
export const LOOKALIKE_ISSUER = testAccount(1);
export const FOO_ISSUER = testAccount(2);
export const SECOND_SIGNER = testAccount(3);
export const FOO = `FOO:${FOO_ISSUER}`;

/**
 * USTRY's SAC instance entry as stellar-sdk 17 serializes it (captured from mainnet
 * `getLedgerEntries` on 2026-12-04). The asset code is NUL-padded, and SEP-51 JSON
 * writes NUL as the two characters `\0`.
 */
export const USTRY_SAC_INSTANCE_JSON = {
  contract_data: {
    ext: 'v0',
    contract: USTRY_SAC,
    key: 'ledger_key_contract_instance',
    durability: 'persistent',
    val: {
      contract_instance: {
        executable: 'stellar_asset',
        storage: [
          {
            key: { symbol: 'METADATA' },
            val: {
              map: [
                { key: { symbol: 'decimal' }, val: { u32: 7 } },
                { key: { symbol: 'name' }, val: { string: USTRY } },
                { key: { symbol: 'symbol' }, val: { string: 'USTRY' } },
              ],
            },
          },
          { key: { vec: [{ symbol: 'Admin' }] }, val: { address: USTRY_SAC_ADMIN } },
          {
            key: { vec: [{ symbol: 'AssetInfo' }] },
            val: {
              vec: [
                { symbol: 'AlphaNum12' },
                {
                  map: [
                    { key: { symbol: 'asset_code' }, val: { string: 'USTRY\\0\\0\\0\\0\\0\\0\\0' } },
                    {
                      key: { symbol: 'issuer' },
                      val: { bytes: 'a38a187d6d41135e7df5c994744828a049e0e07c2133bb4eda21999c67e2c136' },
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    },
  },
};

// ---------------------------------------------------------------------------
// Horizon records
// ---------------------------------------------------------------------------

export function flags(over: Partial<HorizonFlags> = {}): HorizonFlags {
  return { auth_required: false, auth_revocable: true, auth_immutable: false, auth_clawback_enabled: true, ...over };
}

export function issuerAccount(f: HorizonFlags = flags()): HorizonAccount {
  return {
    account_id: USTRY_ISSUER,
    home_domain: 'issuer.example',
    flags: f,
    thresholds: { low_threshold: 1, med_threshold: 2, high_threshold: 2 },
    signers: [
      { key: SECOND_SIGNER, weight: 1, type: 'ed25519_public_key' },
      { key: USTRY_ISSUER, weight: 1, type: 'ed25519_public_key' },
    ],
  };
}

export function assetRecord(over: Partial<HorizonAssetRecord> = {}): HorizonAssetRecord {
  return {
    asset_type: 'credit_alphanum12',
    asset_code: 'USTRY',
    asset_issuer: USTRY_ISSUER,
    contract_id: USTRY_SAC,
    accounts: { authorized: 500, authorized_to_maintain_liabilities: 2, unauthorized: 1 },
    balances: { authorized: '120000.0000000', authorized_to_maintain_liabilities: '10.0000000', unauthorized: '0.0000000' },
    claimable_balances_amount: '0.0000000',
    liquidity_pools_amount: '2010.0000000',
    contracts_amount: '5000.0000000',
    num_claimable_balances: 0,
    num_liquidity_pools: 3,
    num_contracts: 3,
    flags: flags(),
    ...over,
  };
}

/** The same record as Horizon returns it before the SAC is deployed (no `contract_id`). */
export function withoutSac(r: HorizonAssetRecord): HorizonAssetRecord {
  const { contract_id: _deployed, ...rest } = r;
  return rest;
}

export function level(price: string, amount: string): HorizonPriceLevel {
  return { price, amount, price_r: { n: Math.round(Number(price) * 1e7), d: 1e7 } };
}

export function bucket(hoursAgo: number, trades: number, base: string, counter: string): HorizonTradeAggregation {
  const avg = (Number(counter) / Number(base)).toFixed(7);
  return {
    timestamp: String(NOW_MS - hoursAgo * HOUR_MS),
    trade_count: String(trades),
    base_volume: base,
    counter_volume: counter,
    avg,
    high: avg,
    low: avg,
    open: avg,
    close: avg,
  };
}

export function pool(id: number, reserves: [string, string][]): HorizonLiquidityPool {
  return {
    id: id.toString(16).padStart(64, '0'),
    fee_bp: 30,
    type: 'constant_product',
    total_trustlines: '12',
    total_shares: '1000.0000000',
    reserves: reserves.map(([asset, amount]) => ({ asset, amount })),
  };
}

export function page<T>(records: T[], next?: string): unknown {
  return {
    _links: { self: { href: '' }, ...(next ? { next: { href: next } } : {}) },
    _embedded: { records },
  };
}

// ---------------------------------------------------------------------------
// Fake fetch
// ---------------------------------------------------------------------------

export function jsonResponse(status: number, body: unknown): FetchResponseLike {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(text) as unknown,
    text: async () => text,
  };
}

export function textResponse(status: number, text: string): FetchResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(text) as unknown,
    text: async () => text,
  };
}

const NOT_FOUND = {
  type: 'https://stellar.org/horizon-errors/not_found',
  title: 'Resource Missing',
  status: 404,
  detail: 'The resource at the url requested was not found.',
};

/** A route returns a JSON body, a full response, or undefined for a Horizon 404. */
export type Route = (url: URL) => unknown;

export function fakeFetch(route: Route): { fetch: FetchLike; calls: URL[]; headers: (Record<string, string> | undefined)[] } {
  const calls: URL[] = [];
  const headers: (Record<string, string> | undefined)[] = [];
  const fetch: FetchLike = async (raw, init) => {
    const url = new URL(raw);
    calls.push(url);
    headers.push(init?.headers);
    const body = route(url);
    if (body === undefined) return jsonResponse(404, NOT_FOUND);
    if (isResponse(body)) return body;
    return jsonResponse(200, body);
  };
  return { fetch, calls, headers };
}

function isResponse(x: unknown): x is FetchResponseLike {
  return typeof x === 'object' && x !== null && 'ok' in x && 'status' in x && 'json' in x;
}

/** `native` or `CODE:ISSUER` from Horizon's `<prefix>_asset_*` query parameters. */
export function assetParam(url: URL, prefix: string): string {
  if (url.searchParams.get(`${prefix}_asset_type`) === 'native') return 'native';
  return `${url.searchParams.get(`${prefix}_asset_code`)}:${url.searchParams.get(`${prefix}_asset_issuer`)}`;
}

// ---------------------------------------------------------------------------
// A full synthetic USTRY market
// ---------------------------------------------------------------------------

export interface MarketFixture {
  account: HorizonAccount | null;
  asset: HorizonAssetRecord | null;
  sameCode: HorizonAssetRecord[];
  /** Keyed by `selling|buying`. */
  books: Record<string, HorizonOrderBook>;
  /** Keyed by `base|counter`. */
  aggs: Record<string, HorizonTradeAggregation[]>;
  pools: HorizonLiquidityPool[];
  /** `/accounts?asset=` records, in account-id order like Horizon. */
  holders: HorizonHolderRecord[];
}

export const DISTRIBUTION = testAccount(10);

export function holder(account: string, balance: string, asset = USTRY): HorizonHolderRecord {
  const [code = '', issuer = ''] = asset.split(':');
  return {
    account_id: account,
    balances: [
      { asset_type: 'native', balance: '50.0000000' },
      // Same code from another issuer: must not be counted.
      { asset_type: 'credit_alphanum12', asset_code: code, asset_issuer: LOOKALIKE_ISSUER, balance: '999999.0000000' },
      { asset_type: 'credit_alphanum12', asset_code: code, asset_issuer: issuer, balance },
    ],
  };
}

/**
 * Numbers chosen so every derived value can be checked by hand:
 * - USTRY/USDC: bids 1.08 (10,000 USTRY) and 1.00 (50,000), asks 1.09 and 1.20: mid 1.085.
 * - XLM/USDC mid 0.40. USTRY/XLM: one bid at 2.5 XLM (100 USTRY), no asks.
 * - AMMs: USTRY/USDC 1000/1085, USTRY/XLM 1000/2700, USTRY/FOO (unpriced).
 * - 7d volume: 162 USDC + 25 XLM ($10) = $172 in 6 trades.
 */
export function ustryMarket(): MarketFixture {
  const record = assetRecord();
  return {
    account: issuerAccount(),
    asset: record,
    sameCode: [
      record,
      withoutSac(
        assetRecord({
          asset_issuer: LOOKALIKE_ISSUER,
          accounts: { authorized: 3, authorized_to_maintain_liabilities: 0, unauthorized: 0 },
        }),
      ),
    ],
    books: {
      [`${USTRY}|${USDC}`]: {
        bids: [level('1.0800000', '10800.0000000'), level('1.0000000', '50000.0000000')],
        asks: [level('1.0900000', '5000.0000000'), level('1.2000000', '1000.0000000')],
      },
      [`native|${USDC}`]: {
        bids: [level('0.3900000', '39.0000000')],
        asks: [level('0.4100000', '100.0000000')],
      },
      [`${USTRY}|native`]: {
        bids: [level('2.5000000', '250.0000000')],
        asks: [],
      },
    },
    aggs: {
      [`${USTRY}|${USDC}`]: [bucket(3, 3, '100.0000000', '108.0000000'), bucket(1, 2, '50.0000000', '54.0000000')],
      [`${USTRY}|native`]: [bucket(2, 1, '10.0000000', '25.0000000')],
    },
    pools: [
      pool(1, [[USTRY, '1000.0000000'], [USDC, '1085.0000000']]),
      pool(2, [['native', '2700.0000000'], [USTRY, '1000.0000000']]),
      pool(3, [[USTRY, '10.0000000'], [FOO, '10.0000000']]),
    ],
    // Total outstanding 127,020: the distribution account holds 60,000 (47.2%).
    holders: [holder(testAccount(11), '40000.0000000'), holder(DISTRIBUTION, '60000.0000000'), holder(testAccount(12), '20010.0000000'), holder(testAccount(13), '0.0000000')],
  };
}

export function marketRoute(m: MarketFixture): Route {
  return (url) => {
    const path = url.pathname;
    if (path === '/accounts') {
      return url.searchParams.get('asset') === `${m.asset?.asset_code}:${m.asset?.asset_issuer}` ? page(m.holders) : page([]);
    }
    if (path.startsWith('/accounts/')) {
      return m.account && path === `/accounts/${m.account.account_id}` ? m.account : undefined;
    }
    if (path === '/assets') {
      if (url.searchParams.has('asset_issuer')) {
        const hit = m.asset && m.asset.asset_issuer === url.searchParams.get('asset_issuer') ? [m.asset] : [];
        return page(hit);
      }
      return page(m.sameCode.filter((a) => a.asset_code === url.searchParams.get('asset_code')));
    }
    if (path === '/order_book') {
      return m.books[`${assetParam(url, 'selling')}|${assetParam(url, 'buying')}`] ?? { bids: [], asks: [] };
    }
    if (path === '/trade_aggregations') {
      return page(m.aggs[`${assetParam(url, 'base')}|${assetParam(url, 'counter')}`] ?? []);
    }
    if (path === '/liquidity_pools') {
      return page(m.pools.filter((p) => p.reserves.some((r) => r.asset === url.searchParams.get('reserves'))));
    }
    return undefined;
  };
}

// ---------------------------------------------------------------------------
// Fake Soroban
// ---------------------------------------------------------------------------

export function oracleQuote(price: number, ageSecs: number, base = `Stellar:${USDC_SAC}`): OracleQuote {
  return {
    oracle: REFLECTOR_DEX_MAINNET,
    base,
    decimals: 14,
    resolution: 300,
    rawPrice: (BigInt(Math.round(price * 1e7)) * 10n ** 7n).toString(),
    price,
    timestamp: Math.round(NOW_MS / 1000) - ageSecs,
  };
}

export interface FakeSorobanOptions {
  instances?: Record<string, ContractInstance>;
  quote?: OracleQuote | null | Error;
  metadata?: TokenMetadata;
  /** Soroswap pairs keyed by `tokenA|tokenB` (either order is looked up). */
  soroswap?: Record<string, SoroswapPair | Error>;
  /** Aquarius pools keyed by `tokenA|tokenB` (either order is looked up). */
  aquarius?: Record<string, AquariusPool[] | Error>;
}

export function fakeSoroban(opts: FakeSorobanOptions = {}) {
  const instances = opts.instances ?? { [USTRY_SAC]: parseInstanceJson(USTRY_SAC_INSTANCE_JSON) };
  const quote = opts.quote === undefined ? oracleQuote(1.08, 120) : opts.quote;
  return {
    getContractInstance: vi.fn(async (id: string): Promise<ContractInstance | null> => instances[id] ?? null),
    readTokenMetadata: vi.fn(
      async (_id: string): Promise<TokenMetadata> => opts.metadata ?? { decimals: null, name: null, symbol: null },
    ),
    readOracleLastPrice: vi.fn(async (_oracle: string, _asset: string): Promise<OracleQuote | null> => {
      if (quote instanceof Error) throw quote;
      return quote;
    }),
    readSoroswapPair: vi.fn(async (_factory: string, a: string, b: string): Promise<SoroswapPair | null> => {
      const direct = opts.soroswap?.[`${a}|${b}`];
      const reverse = opts.soroswap?.[`${b}|${a}`];
      const hit = direct ?? (reverse && !(reverse instanceof Error) ? { pair: reverse.pair, reserveA: reverse.reserveB, reserveB: reverse.reserveA } : reverse);
      if (hit instanceof Error) throw hit;
      return hit ?? null;
    }),
    readAquariusPools: vi.fn(async (_router: string, a: string, b: string): Promise<AquariusPool[]> => {
      const direct = opts.aquarius?.[`${a}|${b}`];
      const reverse = opts.aquarius?.[`${b}|${a}`];
      if (direct instanceof Error) throw direct;
      if (direct) return direct;
      if (reverse instanceof Error) throw reverse;
      return (reverse ?? []).map((p) => ({ ...p, reserveA: p.reserveB, reserveB: p.reserveA }));
    }),
  } satisfies SorobanReader;
}
