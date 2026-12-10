/**
 * Read-only snapshot of a Blend v2 lending pool, for the pool scan
 * (risk-engine `scan-pool`). Interfaces from blend-contracts-v2 @ `0bf9b74`
 * (docs/INTERFACES.md §21.6), checked live on mainnet 2026-12-05:
 *
 * - pool `get_config() -> PoolConfig { oracle, min_collateral, bstop_rate, status, max_positions }`
 * - pool `get_reserve_list() -> Vec<Address>`
 * - pool `get_reserve(asset) -> Reserve { asset, config: ReserveConfig, data: ReserveData, scalar }`;
 *   `ReserveData.b_rate` / `d_rate` have 12 decimals, so the supply in token
 *   units is ⌊b_supply × b_rate / 1e12⌋ (liabilities likewise with d_*).
 * - oracle (SEP-40) `decimals()`, `base()`, `lastprice(Asset::Stellar(asset))`
 * - backstop `pool_data(pool) -> PoolBackstopData { tokens, shares, q4w_pct,
 *   blnd, usdc, token_spot_price }`; `token_spot_price` is USDC per backstop
 *   token with 7 decimals (5 × the LP's USDC per token, fees ignored).
 */
import { Address, xdr } from '@stellar/stellar-sdk';
import { deriveSacAddress, parseClassicAsset } from './asset.ts';
import { SimulationError, formatSep40Asset } from './soroban.ts';

/**
 * A token's `name()` is whatever its contract returns, so a custom token can
 * call itself `USDC:GA5Z…`. Keep a `CODE:ISSUER`/`native` name only when the
 * address is that asset's SAC on this network; otherwise drop it.
 */
export function verifiedSacName(asset: string, name: unknown, networkPassphrase: string | null): string | null {
  if (typeof name !== 'string' || networkPassphrase === null) return null;
  try {
    return deriveSacAddress(parseClassicAsset(name), networkPassphrase) === asset ? name : null;
  } catch {
    return null;
  }
}

/** What the pool reader needs: a view call and the latest ledger. Implemented by RpcSorobanReader. */
export interface ContractViewer {
  view(contractId: string, fn: string, ...args: xdr.ScVal[]): Promise<unknown>;
  latestLedger(): Promise<{ sequence: number; timestamp: number }>;
  /** The contract's instance storage in the ledger's JSON form (`{ key, val }` ScVal JSON), or null if there is no contract. */
  instanceStorage(contractId: string): Promise<{ key: unknown; val: unknown }[] | null>;
}

/**
 * The backstop a pool reports to: pool storage key `Backstop` (pool/src/storage.rs
 * `BACKSTOP_KEY`, set once in the constructor). Blend v2 has no getter for it.
 */
export async function poolBackstopAddress(viewer: ContractViewer, poolId: string): Promise<string | null> {
  const storage = await viewer.instanceStorage(poolId);
  const entry = storage?.find((e) => (e.key as { symbol?: unknown } | null)?.symbol === 'Backstop');
  const address = (entry?.val as { address?: unknown } | undefined)?.address;
  return typeof address === 'string' ? address : null;
}

export const BLEND_RATE_SCALAR = 10n ** 12n;

export const BLEND_STATUS_NAMES: Record<number, string> = {
  0: 'admin active',
  1: 'active',
  2: 'admin on ice',
  3: 'on ice',
  4: 'admin frozen',
  5: 'frozen',
  6: 'setup',
};

export interface BlendReserveConfig {
  decimals: number;
  /** Ratios as fractions (Blend stores them with 7 decimals). */
  cFactor: number;
  lFactor: number;
  util: number;
  maxUtil: number;
  /** In the token's smallest unit. */
  supplyCap: bigint;
  enabled: boolean;
}

export interface BlendPrice {
  /** Raw SEP-40 price, scaled by 10^oracle decimals. */
  raw: bigint;
  timestamp: number;
}

export interface BlendReserveSnapshot {
  asset: string;
  /** SEP-41 `name()` (`CODE:ISSUER` or `native`), kept only when the address is that asset's SAC; else null. */
  name: string | null;
  config: BlendReserveConfig;
  /** Token units (smallest unit), interest included. */
  totalSupply: bigint;
  totalLiabilities: bigint;
  price: BlendPrice | null;
  /** Why the price could not be read (the call failed), as opposed to the oracle returning None. */
  priceError: string | null;
}

export interface BlendBackstopSnapshot {
  id: string;
  /** Backstop LP tokens (7 decimals). */
  tokens: bigint;
  /** Share of the pool's backstop queued for withdrawal (fraction). */
  q4wShare: number;
  /** USDC per backstop token (fraction of a USDC), from the backstop itself. */
  /**
   * The comet LP's own spot price (USDC per LP share). A single swap moves it,
   * so the backstop value is a snapshot, not a liquidation value.
   */
  tokenSpotPrice: number;
  /** tokens × token spot price, in USDC. */
  valueUsd: number;
}

export interface BlendPoolSnapshot {
  pool: string;
  ledger: { sequence: number; timestamp: number };
  config: {
    oracle: string;
    status: number;
    statusName: string;
    /** In oracle decimals (c_factor-weighted collateral value). */
    minCollateral: bigint;
    bstopRate: number;
    maxPositions: number;
  };
  oracle: { decimals: number | null; base: string | null; error: string | null };
  reserves: BlendReserveSnapshot[];
  backstop: BlendBackstopSnapshot | null;
  backstopError: string | null;
}

type Raw = Record<string, unknown>;

function asRecord(v: unknown, what: string): Raw {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error(`Blend ${what} is not a struct`);
  return v as Raw;
}

function big(v: unknown, what: string): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isInteger(v)) return BigInt(v);
  throw new Error(`Blend ${what} is not an integer`);
}

const ratio = (v: unknown, what: string) => Number(big(v, what)) / 1e7;

export function parseReserveConfig(v: unknown): BlendReserveConfig {
  const c = asRecord(v, 'ReserveConfig');
  return {
    decimals: Number(big(c['decimals'], 'decimals')),
    cFactor: ratio(c['c_factor'], 'c_factor'),
    lFactor: ratio(c['l_factor'], 'l_factor'),
    util: ratio(c['util'], 'util'),
    maxUtil: ratio(c['max_util'], 'max_util'),
    supplyCap: big(c['supply_cap'], 'supply_cap'),
    enabled: c['enabled'] === true,
  };
}

/** Supply and liabilities in token units from `ReserveData` (12-decimal rates). */
export function reserveTotals(v: unknown): { totalSupply: bigint; totalLiabilities: bigint } {
  const d = asRecord(v, 'ReserveData');
  return {
    totalSupply: (big(d['b_supply'], 'b_supply') * big(d['b_rate'], 'b_rate')) / BLEND_RATE_SCALAR,
    totalLiabilities: (big(d['d_supply'], 'd_supply') * big(d['d_rate'], 'd_rate')) / BLEND_RATE_SCALAR,
  };
}

export function parseBackstopData(id: string, v: unknown): BlendBackstopSnapshot {
  const d = asRecord(v, 'PoolBackstopData');
  const tokens = big(d['tokens'], 'tokens');
  const spot = Number(big(d['token_spot_price'], 'token_spot_price')) / 1e7;
  return {
    id,
    tokens,
    q4wShare: Number(big(d['q4w_pct'], 'q4w_pct')) / 1e7,
    tokenSpotPrice: spot,
    valueUsd: (Number(tokens) / 1e7) * spot,
  };
}

/**
 * A contract that answers with an error (simulation failed) is a finding; a
 * transport failure (timeout, 429) is not, so it is rethrown and the scan stops.
 */
function contractError(e: unknown): string {
  if (!(e instanceof SimulationError)) throw e;
  return e.message.slice(0, 300);
}

const sep40Stellar = (asset: string) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Stellar'), new Address(asset).toScVal()]);

/**
 * Read a Blend v2 pool, its oracle prices and its backstop. Read-only.
 * `backstopId`: undefined = the backstop stored in the pool, null = skip it.
 */
export async function readBlendPool(
  viewer: ContractViewer,
  poolId: string,
  backstopId?: string | null,
  networkPassphrase: string | null = null,
): Promise<BlendPoolSnapshot> {
  const [ledger, rawConfig, rawList] = await Promise.all([viewer.latestLedger(), viewer.view(poolId, 'get_config'), viewer.view(poolId, 'get_reserve_list')]);
  const cfg = asRecord(rawConfig, 'PoolConfig');
  const oracle = cfg['oracle'];
  if (typeof oracle !== 'string') throw new Error('Blend PoolConfig.oracle is not an address');
  if (!Array.isArray(rawList) || rawList.some((a) => typeof a !== 'string')) throw new Error('Blend get_reserve_list did not return addresses');
  const status = Number(big(cfg['status'], 'status'));

  let oracleDecimals: number | null = null;
  let oracleBase: string | null = null;
  let oracleError: string | null = null;
  try {
    oracleDecimals = Number(await viewer.view(oracle, 'decimals'));
  } catch (e) {
    oracleError = contractError(e);
  }
  try {
    oracleBase = formatSep40Asset(await viewer.view(oracle, 'base'));
  } catch (e) {
    // `base` is never called by Blend; its absence is not a problem.
    contractError(e);
  }

  // One reserve at a time: public RPCs rate-limit bursts.
  const reserves: BlendReserveSnapshot[] = [];
  for (const asset of rawList as string[]) {
    reserves.push(
      await (async (): Promise<BlendReserveSnapshot> => {
      const [reserve, name] = await Promise.all([
        viewer.view(poolId, 'get_reserve', new Address(asset).toScVal()),
        viewer.view(asset, 'name').catch((e: unknown) => (contractError(e), null)),
      ]);
      const r = asRecord(reserve, 'Reserve');
      let price: BlendPrice | null = null;
      let priceError: string | null = null;
      try {
        const p = await viewer.view(oracle, 'lastprice', sep40Stellar(asset));
        if (p !== null && p !== undefined) {
          const pr = asRecord(p, 'PriceData');
          price = { raw: big(pr['price'], 'price'), timestamp: Number(big(pr['timestamp'], 'timestamp')) };
        }
      } catch (e) {
        priceError = contractError(e);
      }
      return {
        asset,
        name: verifiedSacName(asset, name, networkPassphrase),
        config: parseReserveConfig(r['config']),
        ...reserveTotals(r['data']),
        price,
        priceError,
      };
      })(),
    );
  }

  let backstop: BlendBackstopSnapshot | null = null;
  let backstopError: string | null = null;
  if (backstopId === undefined) {
    backstopId = await poolBackstopAddress(viewer, poolId);
    if (backstopId === null) backstopError = 'the pool stores no Backstop address';
  }
  if (backstopId) {
    try {
      backstop = parseBackstopData(backstopId, await viewer.view(backstopId, 'pool_data', new Address(poolId).toScVal()));
    } catch (e) {
      backstopError = contractError(e);
    }
  }

  return {
    pool: poolId,
    ledger,
    config: {
      oracle,
      status,
      statusName: BLEND_STATUS_NAMES[status] ?? `unknown (${status})`,
      minCollateral: big(cfg['min_collateral'], 'min_collateral'),
      bstopRate: ratio(cfg['bstop_rate'], 'bstop_rate'),
      maxPositions: Number(big(cfg['max_positions'], 'max_positions')),
    },
    oracle: { decimals: oracleDecimals, base: oracleBase, error: oracleError },
    reserves,
    backstop,
    backstopError,
  };
}
