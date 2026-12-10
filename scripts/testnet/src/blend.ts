/**
 * Blend v2 values for the Phase 4 setup: ScVal encoders for the contract
 * types, contract-ID derivation and the backstop threshold. Pure, no network.
 *
 * Every type below was read from the vendored wasm interfaces
 * (`stellar contract info interface`) and blend-contracts-v2 `0bf9b74`
 * (docs/INTERFACES.md §3–6, §17).
 */
import { createHash } from 'node:crypto';
import { Address, StrKey, hash, nativeToScVal, xdr } from '@stellar/stellar-sdk';

/** Blend 7-decimal fixed point. */
export const SCALAR_7 = 10_000_000n;

/** pool/src/pool/actions.rs:23-34 */
export const RequestType = {
  Supply: 0,
  Withdraw: 1,
  SupplyCollateral: 2,
  WithdrawCollateral: 3,
  Borrow: 4,
  Repay: 5,
} as const;

/** Pool status codes (docs/INTERFACES.md §6). */
export const PoolStatus = { AdminActive: 0, Active: 1, AdminOnIce: 2, OnIce: 3, AdminFrozen: 4, Frozen: 5, Setup: 6 } as const;

/** Vendored wasm (scripts/testnet/wasm/blend, blend-utils b05242d) and their SHA-256. */
export const BLEND_WASM = {
  pool: 'a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e',
  backstop: 'c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2',
  pool_factory: '31328050548831f63d2b72e37bcfd0bb7371b7907135755dbe09ed434d755ca9',
  emitter: '438a5528cff17ede6fe515f095c43c5f15727af17d006971485e52462e7e7b89',
  comet: '8abc28913035c07411ed5d134e6bfeab4723d97ddd4d1a22a0605d35c94d1a36',
  comet_factory: 'bf7adb09076853eb3aa569278754111d86e161e35e7dc6a984ecde2b9d6700ae',
} as const;
export type BlendWasm = keyof typeof BLEND_WASM;

export function i128(v: bigint | string | number): xdr.ScVal {
  return nativeToScVal(BigInt(v), { type: 'i128' });
}
export function u32(v: number): xdr.ScVal {
  return nativeToScVal(v, { type: 'u32' });
}
export function u64(v: bigint | number): xdr.ScVal {
  return nativeToScVal(BigInt(v), { type: 'u64' });
}
export function addr(a: string): xdr.ScVal {
  return new Address(a).toScVal();
}
export function bytes32(b: Uint8Array): xdr.ScVal {
  if (b.length !== 32) throw new Error(`expected 32 bytes, got ${b.length}`);
  return xdr.ScVal.scvBytes(Buffer.from(b));
}

/** A `#[contracttype]` struct: an ScMap with symbol keys sorted by name. */
export function struct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  const names = Object.keys(fields).sort();
  return xdr.ScVal.scvMap(names.map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k]! })));
}

/** A `#[contracttype]` enum unit variant: `Vec[Symbol(name)]`. */
export function unitVariant(name: string): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name)]);
}

/** Blend v2 `ReserveConfig`, as the risk engine reports it (`supply_cap` as a decimal string). */
export interface ReserveConfigInput {
  index: number;
  decimals: number;
  c_factor: number;
  l_factor: number;
  util: number;
  max_util: number;
  r_base: number;
  r_one: number;
  r_two: number;
  r_three: number;
  reactivity: number;
  supply_cap: string | bigint;
  enabled: boolean;
}

export function reserveConfigScVal(c: ReserveConfigInput): xdr.ScVal {
  return struct({
    c_factor: u32(c.c_factor),
    decimals: u32(c.decimals),
    enabled: xdr.ScVal.scvBool(c.enabled),
    index: u32(c.index),
    l_factor: u32(c.l_factor),
    max_util: u32(c.max_util),
    r_base: u32(c.r_base),
    r_one: u32(c.r_one),
    r_three: u32(c.r_three),
    r_two: u32(c.r_two),
    reactivity: u32(c.reactivity),
    supply_cap: i128(c.supply_cap),
    util: u32(c.util),
  });
}

/** Pool guard `ReserveLimit` (D18): upper limits on a reserve's parameters. */
export interface ReserveLimitInput {
  max_c_factor: number;
  max_l_factor: number;
  max_supply_cap: string | bigint;
}

export function reserveLimitScVal(l: ReserveLimitInput): xdr.ScVal {
  return struct({ max_c_factor: u32(l.max_c_factor), max_l_factor: u32(l.max_l_factor), max_supply_cap: i128(l.max_supply_cap) });
}

/** The limit that pins a reserve to its current config: any raise then needs the guard's 7-day queue (D18). */
export function limitOf(c: ReserveConfigInput): ReserveLimitInput {
  return { max_c_factor: c.c_factor, max_l_factor: c.l_factor, max_supply_cap: BigInt(c.supply_cap) };
}

/**
 * `Map<Address, ReserveLimit>` for the pool guard's constructor. Soroban maps
 * must be sorted by key; contract addresses order by their 32-byte id.
 */
export function reserveLimitsScVal(limits: Record<string, ReserveLimitInput>): xdr.ScVal {
  const ids = Object.keys(limits);
  for (const id of ids) if (!StrKey.isValidContract(id)) throw new Error(`reserve limit key ${id} is not a contract address`);
  ids.sort((a, b) => Buffer.compare(StrKey.decodeContract(a), StrKey.decodeContract(b)));
  return xdr.ScVal.scvMap(ids.map((id) => new xdr.ScMapEntry({ key: addr(id), val: reserveLimitScVal(limits[id]!) })));
}

/**
 * Blend's own checks on a reserve (pool `config.rs:170-196`, docs/INTERFACES.md §4.2),
 * so a bad config fails here with a reason instead of on chain with #1202.
 */
export function reserveConfigErrors(c: ReserveConfigInput): string[] {
  const e: string[] = [];
  if (c.decimals > 18) e.push('decimals > 18');
  if (c.c_factor > 1e7 || c.l_factor > 1e7) e.push('c_factor or l_factor > 1');
  if (c.util > 9_000_000) e.push('util > 0.9');
  if (c.max_util > 1e7 || c.max_util <= c.util) e.push('max_util must be in (util, 1]');
  if (c.r_base >= 1e7 || c.r_base < 1_000) e.push('r_base must be in [0.0001, 1)');
  if (c.r_one > c.r_two || c.r_two > c.r_three) e.push('r_one <= r_two <= r_three');
  if (c.reactivity > 1_000) e.push('reactivity > 0.0001');
  if (BigInt(c.supply_cap) < 0n) e.push('supply_cap < 0');
  return e;
}

export interface RequestInput {
  request_type: number;
  address: string;
  amount: bigint;
}

export function requestsScVal(requests: RequestInput[]): xdr.ScVal {
  return xdr.ScVal.scvVec(
    requests.map((r) => struct({ address: addr(r.address), amount: i128(r.amount), request_type: u32(r.request_type) })),
  );
}

/**
 * aegis-adapter `AssetConfig` as the risk engine reports it. The D10/D11
 * fields default to 0 (window off, no immediate ref steps) when a report
 * older than risk report 1.1.0 leaves them out.
 */
export interface AdapterConfigInput {
  mode: 'Guarded' | 'Fixed';
  ref_price: string | bigint;
  cap_bps: number;
  hard_band_bps: number;
  low_band_bps?: number;
  window_secs?: number;
  max_age_secs: number;
  max_ref_step_bps?: number;
  /** D13: seconds between two ref steps, at least 3600. */
  min_ref_interval_secs?: number;
  /** D17: the NAV check. Absent or null = off (`NavAsset::Off`, all three fields 0). */
  nav?: AdapterNavInput | null;
}

/** D17 NAV check of an `AssetConfig`: the asset's id in the NAV oracle and the check's parameters. */
export interface AdapterNavInput {
  asset: { kind: 'stellar'; address: string } | { kind: 'other'; symbol: string };
  disagree_bps: number;
  confirm_secs: number;
  nav_max_age_secs: number;
  /** D19 standby: seconds after the stored last good price the adapter may answer from it and the NAV. 0 / absent = off. */
  fallback_secs?: number;
}

function navAssetScVal(n: AdapterNavInput | null | undefined): xdr.ScVal {
  if (!n) return unitVariant('Off');
  const asset =
    n.asset.kind === 'stellar'
      ? xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Stellar'), addr(n.asset.address)])
      : xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Other'), xdr.ScVal.scvSymbol(n.asset.symbol)]);
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Feed'), asset]);
}

/** Struct fields in the XDR map must be sorted by name, as soroban-sdk writes them. */
export function adapterConfigScVal(c: AdapterConfigInput): xdr.ScVal {
  return struct({
    cap_bps: u32(c.cap_bps),
    confirm_secs: u64(c.nav?.confirm_secs ?? 0),
    disagree_bps: u32(c.nav?.disagree_bps ?? 0),
    fallback_secs: u64(c.nav?.fallback_secs ?? 0),
    hard_band_bps: u32(c.hard_band_bps),
    low_band_bps: u32(c.low_band_bps ?? 0),
    max_age_secs: u64(c.max_age_secs),
    max_ref_step_bps: u32(c.max_ref_step_bps ?? 0),
    min_ref_interval_secs: u64(c.min_ref_interval_secs ?? 3_600),
    mode: unitVariant(c.mode),
    nav_asset: navAssetScVal(c.nav),
    nav_max_age_secs: u64(c.nav?.nav_max_age_secs ?? 0),
    ref_price: i128(c.ref_price),
    window_secs: u64(c.window_secs ?? 0),
  });
}

/** pool-factory `PoolInitMeta { backstop, blnd_id, pool_hash }`. */
export function poolInitMetaScVal(m: { backstop: string; blndId: string; poolHashHex: string }): xdr.ScVal {
  return struct({ backstop: addr(m.backstop), blnd_id: addr(m.blndId), pool_hash: bytes32(Buffer.from(m.poolHashHex, 'hex')) });
}

/**
 * Address of a contract deployed by `deployer` with `salt` (what
 * `createCustomContract` produces): SHA-256 of the `ContractId` hash preimage.
 * Lets the emitter be initialized with the backstop's address before the
 * backstop exists, as blend-utils `deployBlend` does.
 */
export function contractIdFor(deployer: string, salt: Uint8Array, passphrase: string): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(passphrase)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({ address: new Address(deployer).toScAddress(), salt: Buffer.from(salt) }),
      ),
    }),
  );
  return StrKey.encodeContract(createHash('sha256').update(preimage.toXDR()).digest());
}

/**
 * Blend v2 backstop threshold (backstop `pool.rs:105-122` @ 0bf9b74): with
 * whole-token BLND and USDC in the pool's share of the backstop LP,
 * `blnd^4 × usdc ≥ 1e25`.
 */
export function backstopThresholdMet(blnd: bigint, usdc: bigint): boolean {
  const b = blnd / SCALAR_7;
  const u = usdc / SCALAR_7;
  return b * b * b * b * u >= 10n ** 25n;
}

/** Whole units → 7-decimal integer, exactly (accepts "12.5"). */
export function units7(amount: string | number): bigint {
  const s = String(amount);
  if (!/^\d+(\.\d{1,7})?$/.test(s)) throw new Error(`bad 7-decimal amount ${s}`);
  const [int, frac = ''] = s.split('.');
  return BigInt(int!) * SCALAR_7 + BigInt(frac.padEnd(7, '0'));
}

/** 7-decimal integer → "1,234.5678901"-free plain decimal string. */
export function fmt7(v: bigint): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const frac = (a % SCALAR_7).toString().padStart(7, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${a / SCALAR_7}${frac ? `.${frac}` : ''}`;
}

/**
 * The adapter's cap price `floor(ref × (10_000 + cap_bps) / 10_000)`
 * (aegis-adapter `cap_price`), in oracle units.
 */
export function capPriceOf(refPrice: bigint, capBps: number): bigint {
  if (refPrice <= 0n || !Number.isInteger(capBps) || capBps < 0) throw new Error('capPriceOf: ref must be > 0 and cap_bps a non-negative integer');
  return (refPrice * (10_000n + BigInt(capBps))) / 10_000n;
}

/**
 * Health factor as Blend computes it (health_factor.rs, docs/INTERFACES.md §5)
 * for one collateral and one liability position, as a 7-decimal integer:
 * collateral × c_factor over liability ÷ l_factor, both in oracle units.
 * Exact bigint math; `l_factor = 0` throws, as Blend traps on it.
 */
export function healthFactor(args: {
  collateralUnderlying: bigint;
  collateralPrice: bigint;
  cFactor: number;
  liabilityUnderlying: bigint;
  liabilityPrice: bigint;
  lFactor: number;
}): bigint {
  if (args.lFactor <= 0) throw new Error('healthFactor: l_factor 0 (Blend divides by it and traps)');
  if (args.collateralPrice <= 0n || args.liabilityPrice <= 0n) throw new Error('healthFactor: prices must be > 0');
  const collateral = (args.collateralUnderlying * args.collateralPrice * BigInt(args.cFactor)) / SCALAR_7;
  const liability = (args.liabilityUnderlying * args.liabilityPrice * SCALAR_7) / BigInt(args.lFactor);
  if (liability <= 0n) throw new Error('healthFactor: no liability');
  return (collateral * SCALAR_7) / liability;
}

/**
 * B_max in debt-token units (7 decimals):
 * supply_cap × p_cap × c_factor × l_factor_debt / p_debt (CLAUDE.md, D2).
 * Exact bigint math.
 */
export function maxBorrow(args: { supplyCap: bigint; capPrice: bigint; cFactor: number; debtPrice: bigint; debtLFactor: number }): bigint {
  if (args.debtPrice <= 0n) throw new Error('maxBorrow: debt price must be > 0');
  return (args.supplyCap * args.capPrice * BigInt(args.cFactor) * BigInt(args.debtLFactor)) / (SCALAR_7 * SCALAR_7 * args.debtPrice);
}
