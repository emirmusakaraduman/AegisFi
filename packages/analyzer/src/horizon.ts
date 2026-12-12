import { assetToString, horizonAssetParams, type ClassicAsset } from './asset.ts';

/** Minimal fetch signature, so tests can inject a mock. */
export type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal; redirect?: 'follow' | 'error' | 'manual' },
) => Promise<FetchResponseLike>;

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  /** A WHATWG body stream, when the fetch implementation has one (used to cap reads). */
  body?: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } } | null;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export interface HttpOptions {
  /** Per-request timeout (default 15 s). */
  timeoutMs?: number;
  /** Retries after a network error, a timeout, 429 or 5xx (default 2). 4xx other than 429 is never retried. */
  retries?: number;
  /** First backoff; doubles per retry, capped at 5 s, with jitter (default 500 ms). */
  retryDelayMs?: number;
  /** Longest wait a `Retry-After` header can ask for; a larger one is capped (default 30 s). */
  maxRetryAfterMs?: number;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Injected for tests: a number in [0, 1) for the backoff jitter. */
  random?: () => number;
}

const DEFAULT_HTTP: Required<Omit<HttpOptions, 'sleep' | 'random'>> = { timeoutMs: 15_000, retries: 2, retryDelayMs: 500, maxRetryAfterMs: 30_000 };
const MAX_BACKOFF_MS = 5_000;

/** `Retry-After` as milliseconds: delta-seconds or an HTTP date. `null` when absent or unusable. */
export function parseRetryAfter(value: string | null | undefined, nowMs: number): number | null {
  if (value === null || value === undefined || value.trim() === '') return null;
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Number(v) * 1000;
  if (!/[A-Za-z]/.test(v)) return null; // a date has a month or day name; '-3' must not parse as a year
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
}
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function retryable(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * fetch with a timeout and bounded retries (audit fix: one slow or flaky
 * Horizon call used to hang or fail the whole analysis).
 */
export async function fetchWithRetry(
  fetchFn: FetchLike,
  url: string,
  init: { headers?: Record<string, string>; redirect?: 'follow' | 'error' | 'manual' },
  http: HttpOptions = {},
): Promise<FetchResponseLike> {
  const o = { ...DEFAULT_HTTP, ...http };
  const sleep = http.sleep ?? realSleep;
  for (let attempt = 0; ; attempt++) {
    // Equal jitter: half the backoff plus a random half, so parallel callers do not retry in step.
    const backoff = Math.min(MAX_BACKOFF_MS, o.retryDelayMs * 2 ** attempt) * (0.5 + 0.5 * (http.random ?? Math.random)());
    let res: FetchResponseLike;
    try {
      res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(o.timeoutMs) });
    } catch (e) {
      if (attempt >= o.retries) {
        const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
        throw new HorizonError(0, url, timedOut ? `Timed out after ${o.timeoutMs} ms: ${url}` : `Request failed: ${url} (${e instanceof Error ? e.message : String(e)})`);
      }
      await sleep(backoff);
      continue;
    }
    if (res.ok || !retryable(res.status) || attempt >= o.retries) return res;
    const after = parseRetryAfter(res.headers?.get('retry-after'), Date.now());
    await sleep(after !== null && after > 0 ? Math.min(o.maxRetryAfterMs, after) : backoff);
  }
}

export class HorizonError extends Error {
  override name = 'HorizonError';
  readonly status: number;
  readonly url: string;

  constructor(status: number, url: string, message: string) {
    super(message);
    this.status = status;
    this.url = url;
  }
}

// ---------------------------------------------------------------------------
// Response shapes (only the fields the analyzer reads)
// ---------------------------------------------------------------------------

export interface HorizonFlags {
  auth_required: boolean;
  auth_revocable: boolean;
  auth_immutable: boolean;
  auth_clawback_enabled: boolean;
}

export interface HorizonAccount {
  account_id: string;
  home_domain?: string;
  flags: HorizonFlags;
  thresholds: { low_threshold: number; med_threshold: number; high_threshold: number };
  signers: { key: string; weight: number; type: string }[];
}

export interface HorizonAssetRecord {
  asset_type: string;
  asset_code: string;
  asset_issuer: string;
  /** Present only once the asset's SAC has been deployed. */
  contract_id?: string;
  accounts: { authorized: number; authorized_to_maintain_liabilities: number; unauthorized: number };
  balances: { authorized: string; authorized_to_maintain_liabilities: string; unauthorized: string };
  claimable_balances_amount: string;
  liquidity_pools_amount: string;
  contracts_amount: string;
  num_claimable_balances: number;
  num_liquidity_pools: number;
  num_contracts: number;
  flags: HorizonFlags;
}

/**
 * One order-book price level. Verified in stellar-horizon `internal/db2/history/orderbook.go`:
 * `price` is always counter per base; ask `amount` is in the BASE asset,
 * bid `amount` is in the COUNTER asset (bids are offers selling the counter).
 */
export interface HorizonPriceLevel {
  price: string;
  amount: string;
  price_r: { n: number; d: number };
}

export interface HorizonOrderBook {
  bids: HorizonPriceLevel[];
  asks: HorizonPriceLevel[];
}

/** A holder from `/accounts?asset=`: only the fields the analyzer reads. */
export interface HorizonHolderRecord {
  account_id: string;
  balances: { asset_type: string; asset_code?: string; asset_issuer?: string; balance: string }[];
}

export interface HorizonLiquidityPool {
  id: string;
  fee_bp: number;
  type: string;
  total_trustlines: string;
  total_shares: string;
  reserves: { asset: string; amount: string }[];
}

/** `timestamp` and `trade_count` are int64 values that Horizon encodes as strings. */
export interface HorizonTradeAggregation {
  timestamp: string | number;
  trade_count: string | number;
  base_volume: string;
  counter_volume: string;
  avg: string;
  high: string;
  low: string;
  open: string;
  close: string;
}

interface Page<T> {
  _embedded: { records: T[] };
  _links?: { next?: { href: string } };
}

/** Horizon's `limit` maximum for collection and order-book endpoints. */
export const HORIZON_MAX_LIMIT = 200;

/** Allowed trade-aggregation resolution used for the 7-day window: 1 hour. */
export const ONE_HOUR_MS = 3_600_000;

export class HorizonClient {
  readonly baseUrl: string;
  private readonly fetchFn: FetchLike;
  private readonly http: HttpOptions;

  constructor(baseUrl: string, fetchFn: FetchLike = globalThis.fetch as unknown as FetchLike, http: HttpOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetchFn = fetchFn;
    this.http = http;
  }

  /** Issuer account: flags, home domain, signers. Throws HorizonError(404) if missing. */
  getAccount(accountId: string): Promise<HorizonAccount> {
    return this.get<HorizonAccount>(`/accounts/${accountId}`);
  }

  /** Asset stats for one code + issuer, or null if Horizon knows no such asset. */
  async getAsset(code: string, issuer: string): Promise<HorizonAssetRecord | null> {
    const page = await this.get<Page<HorizonAssetRecord>>('/assets', {
      asset_code: code,
      asset_issuer: issuer,
    });
    return page._embedded.records[0] ?? null;
  }

  /** Every asset sharing a code (used to spot look-alike issuers). */
  listAssetsByCode(code: string, maxPages = 5): Promise<HorizonAssetRecord[]> {
    return this.collect<HorizonAssetRecord>('/assets', { asset_code: code, limit: String(HORIZON_MAX_LIMIT) }, maxPages);
  }

  /** SDEX order book with `base` as selling and `counter` as buying asset. */
  getOrderBook(base: ClassicAsset, counter: ClassicAsset, limit = HORIZON_MAX_LIMIT): Promise<HorizonOrderBook> {
    return this.get<HorizonOrderBook>('/order_book', {
      ...horizonAssetParams('selling', base),
      ...horizonAssetParams('buying', counter),
      limit: String(limit),
    });
  }

  /**
   * Accounts with a trustline to `asset` (Horizon `/accounts?asset=CODE:ISSUER`),
   * ordered by account id, not balance. A record's `balances` holds every
   * trustline, so filter on code AND issuer. Contract balances are not listed.
   */
  listHolders(asset: ClassicAsset, maxPages: number): Promise<HorizonHolderRecord[]> {
    return this.collect<HorizonHolderRecord>('/accounts', { asset: assetToString(asset), limit: String(HORIZON_MAX_LIMIT) }, maxPages);
  }

  /** Classic constant-product liquidity pools holding `asset`. Soroban AMMs are not on Horizon. */
  listLiquidityPools(asset: ClassicAsset, maxPages = 5): Promise<HorizonLiquidityPool[]> {
    return this.collect<HorizonLiquidityPool>(
      '/liquidity_pools',
      { reserves: assetToString(asset), limit: String(HORIZON_MAX_LIMIT) },
      maxPages,
    );
  }

  /**
   * Trade aggregations (SDEX offers and classic AMM trades both included).
   * Horizon rounds `startTime` up and `endTime` down to the resolution.
   */
  async getTradeAggregations(args: {
    base: ClassicAsset;
    counter: ClassicAsset;
    startTimeMs: number;
    endTimeMs: number;
    resolutionMs: number;
    limit?: number;
  }): Promise<HorizonTradeAggregation[]> {
    const page = await this.get<Page<HorizonTradeAggregation>>('/trade_aggregations', {
      ...horizonAssetParams('base', args.base),
      ...horizonAssetParams('counter', args.counter),
      start_time: String(args.startTimeMs),
      end_time: String(args.endTimeMs),
      resolution: String(args.resolutionMs),
      limit: String(args.limit ?? HORIZON_MAX_LIMIT),
      order: 'asc',
    });
    return page._embedded.records;
  }

  private async collect<T>(path: string, params: Record<string, string>, maxPages: number): Promise<T[]> {
    const records: T[] = [];
    let page = await this.get<Page<T>>(path, params);
    for (let i = 0; ; i++) {
      records.push(...page._embedded.records);
      const next = page._links?.next?.href;
      const limit = Number(params['limit'] ?? HORIZON_MAX_LIMIT);
      if (!next || page._embedded.records.length < limit || i + 1 >= maxPages) break;
      page = await this.getAbsolute<Page<T>>(next);
    }
    return records;
  }

  private get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
    const query = new URLSearchParams(params).toString();
    return this.getAbsolute<T>(`${this.baseUrl}${path}${query ? `?${query}` : ''}`);
  }

  private async getAbsolute<T>(url: string): Promise<T> {
    // Exact base or a path/query under it: a bare prefix check would accept
    // e.g. https://horizon.stellar.org.attacker.example/.
    const b = this.baseUrl;
    if (!(url === b || url.startsWith(`${b}/`) || url.startsWith(`${b}?`))) {
      throw new HorizonError(0, url, `Refusing to follow a link outside ${this.baseUrl}`);
    }
    const res = await fetchWithRetry(this.fetchFn, url, { headers: { Accept: 'application/json' } }, this.http);
    if (!res.ok) {
      // Read the body once as text: a fetch body cannot be read again after a failed json().
      const raw = await res.text().catch(() => '');
      let detail = raw.slice(0, 200);
      try {
        const body = JSON.parse(raw) as { title?: string; detail?: string };
        detail = [body.title, body.detail].filter(Boolean).join(': ');
      } catch {
        // Not a Horizon problem document; keep the raw text.
      }
      throw new HorizonError(res.status, url, `Horizon ${res.status} for ${url}${detail ? ` (${detail})` : ''}`);
    }
    return (await res.json()) as T;
  }
}
