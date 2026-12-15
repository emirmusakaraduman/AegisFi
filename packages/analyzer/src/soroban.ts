import {
  Account,
  Address,
  Contract,
  Keypair,
  StrKey,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import type { ClassicAsset } from './asset.ts';
import type { ContractViewer } from './blend.ts';

export interface TokenMetadata {
  decimals: number | null;
  name: string | null;
  symbol: string | null;
}

export type ContractInstance =
  | {
      executable: 'stellar_asset';
      /** The classic asset this SAC wraps, from its `AssetInfo` storage entry. */
      asset: ClassicAsset | null;
      /** SAC admin: mints, sets authorization, claws back. Defaults to the issuer; can be moved with `set_admin`. */
      admin: string | null;
      metadata: TokenMetadata;
    }
  | {
      executable: 'wasm';
      wasmHash: string;
      metadata: TokenMetadata;
    };

export interface OracleQuote {
  oracle: string;
  /** SEP-40 base asset, e.g. `Stellar:C...` or `Other:USD`. */
  base: string;
  decimals: number;
  /** Seconds between source records; null when the oracle has no `resolution()` (admin-fed feeds). */
  resolution: number | null;
  /** Raw i128 price as a decimal string, scaled by 10^decimals. */
  rawPrice: string;
  price: number;
  /** Price timestamp in seconds, as returned by the oracle. */
  timestamp: number;
}

/** Read-only Soroban access the analyzer needs. Mocked in tests. */
export interface SorobanReader {
  /** The contract's instance entry, or null if no such contract exists. */
  getContractInstance(contractId: string): Promise<ContractInstance | null>;
  /** SEP-41 `decimals`, `name`, `symbol` via simulation; null for any that fail. */
  readTokenMetadata(contractId: string): Promise<TokenMetadata>;
  /** SEP-40 `lastprice(Asset::Stellar(asset))` on `oracle`, or null if the oracle has no price. */
  readOracleLastPrice(oracle: string, assetContractId: string): Promise<OracleQuote | null>;
  /** Soroswap pair of `tokenA` and `tokenB` with raw reserves in that order, or null if there is none. */
  readSoroswapPair(factory: string, tokenA: string, tokenB: string): Promise<SoroswapPair | null>;
  /** Every Aquarius pool of exactly `tokenA` and `tokenB`, raw reserves in that order; empty if none. */
  readAquariusPools(router: string, tokenA: string, tokenB: string): Promise<AquariusPool[]>;
}

/**
 * An Aquarius pool (verified on mainnet and testnet 2026-12-05 against the
 * router the AquariusDeFi/aquarius-sdk `c509e8b4` `networks.ts` names).
 */
export interface AquariusPool {
  pool: string;
  /** `pool_type()`: `constant_product`, `stable` or `concentrated`. */
  poolType: string;
  /** `get_fee_fraction()`: the swap fee in 1/10,000 (basis points), taken from the input. */
  feeBp: number;
  /** Raw u128 reserves (token units × 10^decimals), in the order asked. */
  reserveA: bigint;
  reserveB: bigint;
}

/** Aquarius orders a pool's tokens by their 32-byte contract id (aquarius-sdk `sortTokenIds`). */
export function sortContractIds(ids: string[]): string[] {
  return [...ids].sort((a, b) => Buffer.compare(Buffer.from(StrKey.decodeContract(a)), Buffer.from(StrKey.decodeContract(b))));
}

/**
 * Pool addresses from the router's `get_pools(tokens) -> Map<BytesN<32>, Address>`
 * (key: pool hash). Read from the raw ScVal: `scValToNative` would turn the
 * byte keys into strings.
 */
export function aquariusPoolAddresses(value: xdr.ScVal | null | undefined): string[] {
  if (!value) return [];
  // stellar-sdk 17.5 ScVal: `{ type: 'scvMap', map: [{ key, val }] }` (checked live).
  const v = value as unknown as { type?: string; map?: { val: xdr.ScVal }[] | null };
  if (v.type !== 'scvMap') throw new Error(`Aquarius get_pools returned ${String(v.type)}, not a map`);
  return (v.map ?? []).map((e) => Address.fromScVal(e.val).toString());
}

export interface SoroswapPair {
  pair: string;
  /** Raw i128 reserves (token units × 10^decimals), in the order asked. */
  reserveA: bigint;
  reserveB: bigint;
}

// ---------------------------------------------------------------------------
// Instance parsing. stellar-sdk 17 serializes XDR values to SEP-51 style JSON
// (snake_case keys, `{ symbol: ... }`, `{ vec: [...] }`, `{ map: [...] }`), which
// is stable and easy to walk. Shape verified against mainnet on 2026-12-04.
// ---------------------------------------------------------------------------

type Json = unknown;

function obj(value: Json): Record<string, Json> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, Json>) : null;
}

function symbolOf(value: Json): string | null {
  const o = obj(value);
  return typeof o?.['symbol'] === 'string' ? o['symbol'] : null;
}

/** Matches an `ScVal::Vec([Symbol(name)])` storage key, e.g. `Admin`, `AssetInfo`. */
function isVecSymbolKey(key: Json, name: string): boolean {
  const vec = obj(key)?.['vec'];
  return Array.isArray(vec) && vec.length === 1 && symbolOf(vec[0]) === name;
}

function mapEntries(value: Json): { key: Json; val: Json }[] {
  const map = obj(value)?.['map'];
  return Array.isArray(map) ? (map as { key: Json; val: Json }[]) : [];
}

function mapGet(value: Json, field: string): Json {
  return mapEntries(value).find((e) => symbolOf(e.key) === field)?.val;
}

/** SEP-51 escapes NUL as the two characters `\0`; SAC asset codes are NUL-padded. */
function stripNulPadding(s: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: NUL is exactly what is being stripped.
  return s.replace(/(\\0|\u0000)+$/u, '');
}

function parseMetadata(storage: { key: Json; val: Json }[]): TokenMetadata {
  const meta = storage.find((e) => symbolOf(e.key) === 'METADATA')?.val;
  const decimal = obj(mapGet(meta, 'decimal'))?.['u32'];
  const name = obj(mapGet(meta, 'name'))?.['string'];
  const symbol = obj(mapGet(meta, 'symbol'))?.['string'];
  return {
    decimals: typeof decimal === 'number' ? decimal : null,
    name: typeof name === 'string' ? name : null,
    symbol: typeof symbol === 'string' ? symbol : null,
  };
}

function parseAssetInfo(value: Json): ClassicAsset | null {
  const vec = obj(value)?.['vec'];
  if (!Array.isArray(vec) || vec.length === 0) return null;
  const variant = symbolOf(vec[0]);
  if (variant === 'Native') return { kind: 'native' };
  if (variant !== 'AlphaNum4' && variant !== 'AlphaNum12') return null;
  const code = obj(mapGet(vec[1], 'asset_code'))?.['string'];
  const issuerHex = obj(mapGet(vec[1], 'issuer'))?.['bytes'];
  if (typeof code !== 'string' || typeof issuerHex !== 'string') return null;
  return {
    kind: 'credit',
    code: stripNulPadding(code),
    issuer: StrKey.encodeEd25519PublicKey(Buffer.from(issuerHex, 'hex')),
  };
}

/** Fallback: a SAC's METADATA name is `CODE:ISSUER` (or `native`). */
function assetFromSacName(name: string | null): ClassicAsset | null {
  if (name === 'native') return { kind: 'native' };
  const [code, issuer] = (name ?? '').split(':');
  if (code && issuer && StrKey.isValidEd25519PublicKey(issuer)) return { kind: 'credit', code, issuer };
  return null;
}

/** Parse the JSON form of a `LedgerEntryData::ContractData` holding a contract instance. */
export function parseInstanceJson(entryJson: Json): ContractInstance {
  const instance = obj(obj(obj(obj(entryJson)?.['contract_data'])?.['val'])?.['contract_instance']);
  if (!instance) throw new Error('Ledger entry is not a contract instance');
  const storageRaw = instance['storage'];
  const storage = Array.isArray(storageRaw) ? (storageRaw as { key: Json; val: Json }[]) : [];
  const metadata = parseMetadata(storage);
  const executable = instance['executable'];

  if (executable === 'stellar_asset') {
    const assetInfo = storage.find((e) => isVecSymbolKey(e.key, 'AssetInfo'))?.val;
    const adminVal = obj(storage.find((e) => isVecSymbolKey(e.key, 'Admin'))?.val)?.['address'];
    return {
      executable: 'stellar_asset',
      asset: parseAssetInfo(assetInfo) ?? assetFromSacName(metadata.name),
      admin: typeof adminVal === 'string' ? adminVal : null,
      metadata,
    };
  }
  const wasmHash = obj(executable)?.['wasm'];
  if (typeof wasmHash === 'string') {
    return { executable: 'wasm', wasmHash, metadata };
  }
  throw new Error(`Unknown contract executable: ${JSON.stringify(executable)}`);
}

/** Render a decoded SEP-40 `Asset` (scValToNative gives `['Stellar', 'C...']`). */
export function formatSep40Asset(native: unknown): string {
  if (Array.isArray(native) && native.length === 2) return `${String(native[0])}:${String(native[1])}`;
  return String(native);
}

// ---------------------------------------------------------------------------
// RPC implementation
// ---------------------------------------------------------------------------

/** The contract call itself failed in simulation (an answer from the contract), as opposed to a transport error. */
export class SimulationError extends Error {
  override name = 'SimulationError';
}

/** Backoff for transport retries; 429 (rate limit) waits longer. */
function retryDelayMs(e: unknown, attempt: number): number {
  const status = (e as { response?: { status?: number } } | null)?.response?.status;
  return (status === 429 ? 2_000 : 500) * 2 ** attempt;
}

export class RpcSorobanReader implements SorobanReader, ContractViewer {
  private readonly server: rpc.Server;
  private readonly passphrase: string;
  /** Simulation needs a source account but never checks that it exists. */
  private readonly simSource = new Account(Keypair.random().publicKey(), '0');

  constructor(rpcUrl: string, passphrase: string, opts: { timeoutMs?: number; retries?: number } = {}) {
    this.server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://'), timeout: opts.timeoutMs ?? 20_000 });
    this.passphrase = passphrase;
    this.retries = opts.retries ?? 1;
  }

  private readonly retries: number;

  /** Retry transport failures (timeouts, 5xx); a simulation error is an answer, not a failure. */
  private async rpcCall<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call();
      } catch (e) {
        if (attempt >= this.retries) throw e;
        await new Promise((r) => setTimeout(r, retryDelayMs(e, attempt)));
      }
    }
  }

  async getContractInstance(contractId: string): Promise<ContractInstance | null> {
    const res = await this.rpcCall(() => this.server.getLedgerEntries(new Contract(contractId).getFootprint()));
    const entry = res.entries[0];
    if (!entry) return null;
    return parseInstanceJson(JSON.parse(JSON.stringify(entry.val)));
  }

  async readTokenMetadata(contractId: string): Promise<TokenMetadata> {
    const [decimals, name, symbol] = await Promise.all([
      this.viewLenient(contractId, 'decimals'),
      this.viewLenient(contractId, 'name'),
      this.viewLenient(contractId, 'symbol'),
    ]);
    return {
      decimals: typeof decimals === 'number' ? decimals : null,
      name: typeof name === 'string' ? name : null,
      symbol: typeof symbol === 'string' ? symbol : null,
    };
  }

  async readOracleLastPrice(oracle: string, assetContractId: string): Promise<OracleQuote | null> {
    const sep40Asset = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Stellar'), new Address(assetContractId).toScVal()]);
    const [last, decimals, base, resolution] = await Promise.all([
      this.view(oracle, 'lastprice', sep40Asset),
      this.view(oracle, 'decimals'),
      this.viewOrNull(oracle, 'base'),
      this.viewOrNull(oracle, 'resolution'),
    ]);
    if (last === null || last === undefined) return null;
    const { price, timestamp } = last as { price: bigint; timestamp: bigint };
    const dec = Number(decimals);
    return {
      oracle,
      base: formatSep40Asset(base),
      decimals: dec,
      resolution: typeof resolution === 'number' ? resolution : null,
      rawPrice: price.toString(),
      price: Number(price) / 10 ** dec,
      timestamp: Number(timestamp),
    };
  }

  /**
   * soroswap/core 6eade008: factory `pair_exists(a, b) -> Result<bool>` and
   * `get_pair(a, b) -> Result<Address>` (order-free); pair `token_0()`,
   * `get_reserves() -> (i128, i128)` in token_0 / token_1 order.
   */
  async readSoroswapPair(factory: string, tokenA: string, tokenB: string): Promise<SoroswapPair | null> {
    const a = new Address(tokenA).toScVal();
    const b = new Address(tokenB).toScVal();
    if ((await this.view(factory, 'pair_exists', a, b)) !== true) return null;
    const pair = await this.view(factory, 'get_pair', a, b);
    if (typeof pair !== 'string') throw new Error(`Soroswap get_pair returned ${String(pair)}`);
    const [token0, reserves] = await Promise.all([this.view(pair, 'token_0'), this.view(pair, 'get_reserves')]);
    if (!Array.isArray(reserves) || reserves.length !== 2) throw new Error('Soroswap get_reserves returned an unexpected value');
    const [r0, r1] = reserves as [bigint, bigint];
    return token0 === tokenA ? { pair, reserveA: BigInt(r0), reserveB: BigInt(r1) } : { pair, reserveA: BigInt(r1), reserveB: BigInt(r0) };
  }

  /**
   * Aquarius (aquarius-sdk `c509e8b4`, checked live 2026-12-05): router
   * `get_pools(Vec<Address> sorted) -> Map<BytesN<32>, Address>`; pool
   * `pool_type() -> Symbol`, `get_fee_fraction() -> u32` (bps),
   * `get_tokens() -> Vec<Address>`, `get_reserves() -> Vec<u128>` in token order.
   */
  async readAquariusPools(router: string, tokenA: string, tokenB: string): Promise<AquariusPool[]> {
    const tokens = xdr.ScVal.scvVec(sortContractIds([tokenA, tokenB]).map((t) => new Address(t).toScVal()));
    const pools = aquariusPoolAddresses(await this.viewRaw(router, 'get_pools', tokens));
    return Promise.all(
      pools.map(async (pool) => {
        const [poolType, fee, poolTokens, reserves] = await Promise.all([
          this.view(pool, 'pool_type'),
          this.view(pool, 'get_fee_fraction'),
          this.view(pool, 'get_tokens'),
          this.view(pool, 'get_reserves'),
        ]);
        if (!Array.isArray(poolTokens) || !Array.isArray(reserves) || poolTokens.length !== reserves.length) {
          throw new Error(`Aquarius pool ${pool} returned unexpected tokens or reserves`);
        }
        const iA = poolTokens.indexOf(tokenA);
        const iB = poolTokens.indexOf(tokenB);
        if (iA < 0 || iB < 0 || poolTokens.length !== 2) throw new Error(`Aquarius pool ${pool} is not a ${tokenA}/${tokenB} pool`);
        return {
          pool,
          poolType: String(poolType),
          feeBp: Number(fee),
          reserveA: BigInt(reserves[iA] as bigint),
          reserveB: BigInt(reserves[iB] as bigint),
        };
      }),
    );
  }

  private async viewRaw(contractId: string, fn: string, ...args: xdr.ScVal[]): Promise<xdr.ScVal | null> {
    const tx = new TransactionBuilder(this.simSource, { fee: '100', networkPassphrase: this.passphrase })
      .addOperation(new Contract(contractId).call(fn, ...args))
      .setTimeout(30)
      .build();
    const sim = await this.rpcCall(() => this.server.simulateTransaction(tx));
    if (rpc.Api.isSimulationError(sim)) {
      throw new SimulationError(`Simulation of ${contractId}.${fn} failed: ${String(sim.error).slice(0, 200)}`);
    }
    return sim.result?.retval ?? null;
  }

  /** Instance storage of a contract, as the ledger entry's JSON form; null if there is no such contract. */
  async instanceStorage(contractId: string): Promise<{ key: unknown; val: unknown }[] | null> {
    const res = await this.rpcCall(() => this.server.getLedgerEntries(new Contract(contractId).getFootprint()));
    const entry = res.entries[0];
    if (!entry) return null;
    const json = JSON.parse(JSON.stringify(entry.val)) as { contract_data?: { val?: { contract_instance?: { storage?: unknown } } } };
    const storage = json.contract_data?.val?.contract_instance?.storage;
    return Array.isArray(storage) ? (storage as { key: unknown; val: unknown }[]) : [];
  }

  /** Latest ledger sequence and close time (seconds). */
  async latestLedger(): Promise<{ sequence: number; timestamp: number }> {
    const l = await this.rpcCall(() => this.server.getLatestLedger());
    return { sequence: l.sequence, timestamp: Number(l.closeTime) };
  }

  /** Simulate a read-only call and decode the result with `scValToNative`. */
  async view(contractId: string, fn: string, ...args: xdr.ScVal[]): Promise<unknown> {
    const retval = await this.viewRaw(contractId, fn, ...args);
    return retval ? scValToNative(retval) : null;
  }

  /**
   * Null when the contract answers with an error (the function is absent); any other failure
   * (network, RPC) is thrown, so a transport error is never mistaken for "the contract has no such function".
   */
  private async viewOrNull(contractId: string, fn: string, ...args: xdr.ScVal[]): Promise<unknown> {
    try {
      return await this.view(contractId, fn, ...args);
    } catch (e) {
      if (e instanceof SimulationError) return null;
      throw e;
    }
  }

  /** Token metadata is best effort: unknown decimals already block the card downstream. */
  private async viewLenient(contractId: string, fn: string): Promise<unknown> {
    try {
      return await this.view(contractId, fn);
    } catch {
      return null;
    }
  }
}
