# Interfaces: Blend v2, SEP-40, Reflector, blend-utils, SAC

Phase 0 research notes, extended in Phase 1 (§14: Horizon market data,
Reflector on mainnet, SAC admin, stellar-sdk 17). Every statement below was
checked against source code or a live testnet/mainnet endpoint on
**2026-12-04**. Where the project brief (`CLAUDE.md`, "Bilinen teknik
gerçekler") differs from the source, §1 lists it.

## 0. Sources

| Source | Repo / endpoint | Commit / version | Date |
| --- | --- | --- | --- |
| Blend v2 contracts | github.com/blend-capital/blend-contracts-v2 | `0bf9b74` (pool crate `2.0.0`) | 2026-10-26 |
| blend-utils | github.com/blend-capital/blend-utils | `b05242d` | 2025-12-18 |
| Oracle aggregator | github.com/blend-capital/oracle-aggregator | `b97e0a8` | 2025-04-11 |
| SEP-40 spec | github.com/stellar/stellar-protocol `ecosystem/sep-0040.md` | `f00668e` (spec v0.1.0, Draft) | 2026-12-02 |
| `sep-40-oracle` crate | github.com/script3/sep-40-oracle | `ffd0fae` (v1.4.0) | 2026-01-26 |
| Reflector | github.com/reflector-network/reflector-contract | `b006d29` | 2026-10-14 |
| Stellar Asset Contract | github.com/stellar/rs-soroban-env `soroban-env-host/src/builtin_contracts/stellar_asset_contract` | `cacb0a9` | 2026-11-30 |
| `soroban-fixed-point-math` | crates.io | 1.3.0 (the version Blend v2 pins) | — |
| Testnet RPC | soroban-testnet.stellar.org `getVersionInfo` | protocol **30**, RPC 30.0.1 | 2026-12-04 |
| Testnet Horizon | horizon-testnet.stellar.org `/accounts`, `/assets` | live response | 2026-12-04 |
| Horizon server (Phase 1) | github.com/stellar/stellar-horizon | `4e13b1b` | 2026-12-04 |
| Mainnet Horizon / RPC (Phase 1, read-only) | horizon.stellar.org, mainnet.sorobanrpc.com | live responses | 2026-12-04 |

Paths like `pool/src/pool/pool.rs:119` refer to the Blend v2 repo at the commit above.

---

## 1. Differences from the brief's "known facts"

| Brief says | Source says | Evidence |
| --- | --- | --- |
| Pool-level field `backstop_take_rate` | The stored field is **`bstop_rate`**. `backstop_take_rate` is only the argument name of `update_pool` and the factory's `deploy`. `PoolConfig` also has a **`status`** field. | `pool/src/storage.rs:26-32` |
| Blend fetches price with `lastprice(Asset::Stellar(addr))` | Correct, and it **also calls `decimals()`**. It calls **nothing else** on the oracle (no `base`, `assets`, `resolution`, `price`, `prices`). | `pool/src/pool/pool.rs:102-131` |
| (Open question in brief) Does Blend check the timestamp? | **Yes.** It panics with `InvalidPrice` (#1210) if `timestamp + 86400 < ledger.timestamp()` (older than 24 h) **or** `price <= 0`. | `pool/src/pool/pool.rs:126` |
| Adapter returns `None` to signal "no price" | Blend does `lastprice(..).unwrap_optimized()`. `None` **traps the whole transaction** (no contract error code). There is no graceful fallback. Consequences in §13 (D1). | `pool/src/pool/pool.rs:125` |
| Reserve parameters can be set by the admin | They can, but via `queue_set_reserve` + `set_reserve`. Once the pool has left its initial status (6), every reserve change is **time-locked for 7 days**. | `pool/src/pool/config.rs:81` |
| `l_factor = 0` if RWA is not lent out | Allowed at creation, but **`l_factor` can never be changed from non-zero to 0** later. `l_factor = 0` makes any borrow of that reserve trap (division by zero in the health-factor math), so it is effectively non-borrowable, but there is no explicit error. | `pool/src/pool/config.rs:186-196`, `pool/src/pool/reserve.rs:191-194` |
| Rates use 7 decimals | Correct, with hard limits: `util ≤ 0.9`, `util < max_util ≤ 1`, `0.0001 ≤ r_base < 1`, `r_one ≤ r_two ≤ r_three`, `reactivity ≤ 0.0001`, `decimals ≤ 18`, `c_factor, l_factor ≤ 1`. | `pool/src/pool/config.rs:170-184` |
| `min_collateral` is a pool-level minimum | It is compared with the **c_factor-weighted** collateral value in **oracle decimals** (`collateral_base`), only when the user has liabilities after a health-checked action. | `pool/src/pool/submit.rs:188-195` |
| `B_max = supply_cap × p_cap × c_factor` | Upper bound holds in USD terms. Precisely, in debt-token units: `B_max ≤ supply_cap × p_cap × c_factor × l_factor_debt / p_debt`. Because `l_factor ≤ 1`, the brief's formula is an upper bound **only if the debt asset's price cannot be pushed down**. See §13 (D2). | `pool/src/pool/health_factor.rs`, `pool/src/pool/reserve.rs:191-204` |
| Reflector is the mainnet source | Reflector now ships **two** oracle contracts. **ReflectorPulse** is SEP-40 compatible. **ReflectorBeam** has `lastprice(caller, asset)` with an extra `caller` argument, so it is **not** call-compatible with Blend or with a plain SEP-40 client. | `pulse-contract/src/lib.rs:190`, `beam-contract/src/lib.rs:201` |
| Use the `sep-40-oracle` crate | `sep-40-oracle` 1.4.0 pins **soroban-sdk 25**. Blend v2 pins sep-40-oracle 1.2.0 / soroban-sdk 22. Testnet runs protocol 30 (soroban-sdk 30). Mixing SDK majors in one build is not workable, so we define the SEP-40 types locally (same names → same XDR). | §7 |
| blend-utils scripts `deploy-pool`, `mint-lp`, `fund-backstop`, `get-backstop-threshold` | All exist under `src/v2/user-scripts/`, plus `set-status`, `update-status`, `reward-zone-add`, `revoke-admin`, `distribute`. | §10 |
| Backstop threshold | Exact on-chain formula: `(blnd/1e7)^4 × (usdc/1e7) ≥ 1e25`, where `blnd`/`usdc` are the pool's share of the BLND/USDC inside the backstop's LP tokens. | `pool/src/pool/status.rs:129-140` |
| Testnet setup with Blend's shared BLND/USDC | Blend's testnet BLND and USDC are classic assets issued by Blend's own key. We **cannot mint them**. Phase 4 must deploy its own Blend stack or source the tokens another way. | §10 |

Confirmed as stated in the brief: oracle address is immutable; `ReserveConfig` field list; no separate liquidation threshold (liquidation when HF < 1); no per-collateral borrow limit; SEP-40 function list and `PriceData { price: i128, timestamp: u64 }`; Horizon issuer flags.

---

## 2. Blend v2 pool → oracle calls

### 2.1 The only two calls

```rust
// pool/src/pool/pool.rs:102-131 (Blend v2 @ 0bf9b74)
pub fn load_price_decimals(&mut self, e: &Env) -> u32 {
    if let Some(decimals) = self.price_decimals { return decimals; }
    let oracle_client = PriceFeedClient::new(e, &self.config.oracle);
    let decimals = oracle_client.decimals();
    self.price_decimals = Some(decimals);
    decimals
}

pub fn load_price(&mut self, e: &Env, asset: &Address) -> i128 {
    if let Some(price) = self.prices.get(asset.clone()) { return price; }
    let oracle_client = PriceFeedClient::new(e, &self.config.oracle);
    let oracle_asset = Asset::Stellar(asset.clone());
    let price_data = oracle_client.lastprice(&oracle_asset).unwrap_optimized();
    if price_data.timestamp + 24 * 60 * 60 < e.ledger().timestamp() || price_data.price <= 0 {
        panic_with_error!(e, PoolError::InvalidPrice); // #1210
    }
    self.prices.set(asset.clone(), price_data.price);
    price_data.price
}
```

- **Signatures the adapter must serve exactly:** `decimals(env) -> u32` and
  `lastprice(env, asset: Asset) -> Option<PriceData>`.
- **Asset key:** `Asset::Stellar(<reserve underlying token address>)`. For a
  classic asset this is its SAC address. Blend never uses `Asset::Other`.
- **Base asset:** never queried. All prices must simply be in one common base
  (USD in practice) and one common `decimals()`.
- **Caching:** both decimals and each asset's price are fetched at most once per
  pool invocation (in-memory `Pool` struct), then reused.
- **Staleness:** Blend's own check is 24 h. The adapter's `max_age_secs` must be
  well below 86,400 to add anything.
- **`price <= 0`:** rejected by Blend (#1210). The adapter never needs to return 0.
- **`None`:** `unwrap_optimized()` → wasm trap. The calling transaction fails.

### 2.2 Where prices are loaded

`load_price` is called from three places (non-test code):

| Caller | When | Assets priced |
| --- | --- | --- |
| `PositionData::calculate_from_positions` (`pool/src/pool/health_factor.rs:42`) | Health check of `submit` (borrow, withdraw collateral, fill/delete liquidation, flash loan), user liquidation auction creation | **Every** reserve where the user has collateral **or** liabilities |
| `create_bad_debt_auction_data` (`pool/src/auctions/bad_debt_auction.rs:55`) | Bad-debt auction | Liability reserves |
| `create_interest_auction_data` (`pool/src/auctions/backstop_interest_auction.rs:48`) | Backstop interest auction | Reserves in the lot |

Actions that **do not** load prices: supply, supply collateral, withdraw (non-collateral), repay. They have no health check unless combined with a checked action in the same `submit`.

### 2.3 Decimals

- Blend reads `decimals()` from the oracle and uses `10^decimals` as the
  scalar for all base-currency values (health factor, `min_collateral`,
  auction minimums).
- Token amounts are scaled by each reserve's own `ReserveConfig.decimals`.
  Value = `price × amount / 10^reserve.decimals`, in oracle decimals.
- The interest auction requires at least `200 × 10^decimals` of value
  (`backstop_interest_auction.rs:65`), i.e. 200 units of the base currency.
- The adapter must report one `decimals()` value that all returned prices,
  `ref_price` and caps are expressed in. Simplest: store the source oracle's
  decimals at configuration time and return prices unscaled.
  (Blend's oracle-aggregator instead normalizes source decimals to its own, §9.)

---

## 3. Pool configuration

```rust
// pool/src/storage.rs:26-32
pub struct PoolConfig {
    pub oracle: Address,      // the contract address of the oracle
    pub min_collateral: i128, // in oracle decimals, compared to c_factor-weighted collateral
    pub bstop_rate: u32,      // backstop take rate on interest, 7 decimals
    pub status: u32,          // pool status, see §6
    pub max_positions: u32,   // max effective positions per user and per auction
}
```

| Function | Signature (Blend v2) | Notes |
| --- | --- | --- |
| Pool constructor | `__constructor(admin: Address, name: String, oracle: Address, bstop_rate: u32, max_positions: u32, min_collateral: i128, backstop_id: Address, blnd_id: Address)` | Called by the factory. Sets `status = 6`. `contract.rs:340` |
| Factory deploy | `deploy(admin: Address, name: String, salt: BytesN<32>, oracle: Address, backstop_take_rate: u32, max_positions: u32, min_collateral: i128) -> Address` | `admin.require_auth()`. `pool-factory/src/pool_factory.rs:28` |
| Update | `update_pool(backstop_take_rate: u32, max_positions: u32, min_collateral: i128)` | Admin only. **Cannot change `oracle`.** `contract.rs:392` |
| Read | `get_config() -> PoolConfig` | |

- **Oracle immutability confirmed:** `oracle` is written only in
  `execute_initialize`; `execute_update_pool` touches only `bstop_rate`,
  `max_positions`, `min_collateral`. The pool, backstop and factory crates have
  no `upgrade` / `update_current_contract_wasm` function.
- Validation (`pool/src/pool/config.rs:198-213`): `bstop_rate < 1e7`;
  `2 ≤ max_positions ≤ 60`; `min_collateral ≥ 0`.

---

## 4. Reserve configuration

```rust
// pool/src/storage.rs:45-59
pub struct ReserveConfig {
    pub index: u32,       // ignored on input; assigned by the pool
    pub decimals: u32,    // decimals of the underlying and the b/d tokens
    pub c_factor: u32,    // 7 decimals
    pub l_factor: u32,    // 7 decimals
    pub util: u32,        // target utilization, 7 decimals
    pub max_util: u32,    // 7 decimals
    pub r_base: u32,      // 7 decimals
    pub r_one: u32,
    pub r_two: u32,
    pub r_three: u32,
    pub reactivity: u32,  // 7 decimals
    pub supply_cap: i128, // in underlying token units
    pub enabled: bool,
}
```

### 4.1 Setting reserves

| Function | Signature |
| --- | --- |
| Queue | `queue_set_reserve(asset: Address, metadata: ReserveConfig)` (admin) |
| Apply | `set_reserve(asset: Address) -> u32` (anyone, after unlock; returns index) |
| Cancel | `cancel_set_reserve(asset: Address)` (admin) |
| Read | `get_reserve(asset: Address) -> Reserve`, `get_reserve_list() -> Vec<Address>` |

- **Timelock:** `unlock_time = now` while the pool status is 6 (initial);
  otherwise `now + 604800` (7 days). `config.rs:79-82`.
  → Configure every reserve **before** leaving status 6.
- Max 30 reserves per pool (`MAX_RESERVES`).

### 4.2 Validation (`config.rs:170-196`)

Rejected with `InvalidReserveMetadata` if any of:

- `decimals > 18`
- `c_factor > 1e7` or `l_factor > 1e7`
- `util > 0_9000000`
- `max_util > 1e7` or `max_util <= util`
- `r_base >= 1e7` or `r_base < 0_0001000`
- `r_one > r_two` or `r_two > r_three`
- `reactivity > 0_0001000`
- on update: `decimals` changed, or `l_factor` changed from non-zero to 0

(blend-utils' `deploy-pool.ts` comment says util "must be under 950_0000"; the
contract actually caps it at 900_0000.)

### 4.3 How each field is enforced

| Field | Enforced where | Effect |
| --- | --- | --- |
| `supply_cap` | `apply_supply`, `apply_supply_collateral` (`actions.rs:300, 351`) | Panics `ExceededSupplyCap` (#1220) if `total_supply` (all bTokens × b_rate, **collateral and non-collateral, incl. accrued interest**) exceeds the cap. |
| `max_util` | `validate_submit` for each reserve **borrowed** in that submit (`submit.rs:179-184`) | Limits how much of the **lent** asset (e.g. USDC) can be borrowed. Not checked on withdraw. |
| util < 100% | withdraw, withdraw collateral, borrow | Liquidity check. |
| `enabled = false` | `Reserve::require_action_allowed` (`reserve.rs:146-156`) | Blocks supply, supply collateral, borrow. Withdraw, repay and liquidations still work. |
| `c_factor` | `to_effective_asset_from_b_token` (`reserve.rs:201-204`) | Effective collateral = amount × c_factor. |
| `l_factor` | `to_effective_asset_from_d_token` (`reserve.rs:191-194`) | Effective liability = amount ÷ l_factor. `l_factor = 0` → `fixed_div_ceil` by zero → `unwrap_optimized` trap (soroban-fixed-point-math 1.3.0 `i128.rs:96-98`). Any health check on a user holding that liability traps, so borrowing it always fails. |

---

## 5. Health factor, borrowing, liquidation

From `pool/src/pool/health_factor.rs` and `pool/src/pool/submit.rs`:

```
collateral_base = Σ price_i × bTokenAmount_i × b_rate_i × c_factor_i / 10^dec_i
liability_base  = Σ price_j × dTokenAmount_j × d_rate_j / l_factor_j / 10^dec_j
HF              = collateral_base / liability_base          (oracle-decimals fixed point)
```

- **Borrow / withdraw-collateral check:** `HF ≥ 1.0000100` required
  (`is_hf_under(1_0000100)` → `InvalidHf` #1205), then
  `collateral_base ≥ min_collateral` (`MinCollateralNotMet` #1224). `submit.rs:186-195`.
- **Liquidation:** `new_auction(auction_type = 0, user, bid, lot, percent)`
  is allowed only if `liability_base > collateral_base`, i.e. HF < 1
  (`user_liquidation_auction.rs:50`). No separate liquidation threshold. Confirmed.
- **Filling a liquidation** moves the lot (collateral bTokens) and bid
  (liabilities) into the filler's positions (`add_positions`,
  `user_liquidation_auction.rs:216`). No underlying RWA token moves, but the
  **filler's** health is checked, which prices the RWA again.
- **No per-collateral borrow limit.** The only per-asset limits are
  `supply_cap` (collateral side) and `max_util` (lent side).
- Flash loans exist (`flash_loan`), and the flash-loaned asset is always
  health-checked and `max_util`-checked.

---

## 6. Pool status and backstop threshold

Status codes (`contract.rs:160-195`, `config.rs:31`, `pool.rs:75-82`):

| Status | Meaning | Borrow | Supply |
| --- | --- | --- | --- |
| 0 | Admin active | yes | yes |
| 1 | Active (backstop healthy) | yes | yes |
| 2 | Admin on-ice | no | yes |
| 3 | On-ice (threshold not met or ≥ 30% queued for withdrawal) | no | yes |
| 4 | Admin frozen | no | no |
| 5 | Frozen (≥ 60% queued) | no | no |
| 6 | Initial status set by the constructor; reserve changes have no timelock | no | no |

- `set_status(0)` (admin) requires the backstop threshold and < 50% queued.
  `set_status(2|3)` only requires < 75% queued. `set_status(4)` always works.
- `update_status()` (anyone) panics in status 4 and 6.
- Threshold (`status.rs:129-140`):

```rust
let bal_blnd = pool_backstop_data.blnd / SCALAR_7;   // whole BLND in the pool's backstop LP share
let bal_usdc = pool_backstop_data.usdc / SCALAR_7;   // whole USDC in the pool's backstop LP share
threshold = bal_blnd^4 × bal_usdc × 1e7 / 1e25       // met when threshold ≥ 1e7
```

The backstop token is the BLND:USDC 80/20 Comet LP. blend-utils'
`get-backstop-threshold.ts` computes the LP amount needed with
`K_THRESHOLD = 100_000` and `k = blnd^0.8 × usdc^0.2`.

---

## 7. SEP-40

Spec (`sep-0040.md`, v0.1.0, Draft):

```rust
#[contracttype] pub struct PriceData { price: i128, timestamp: u64 }
#[contracttype] enum Asset { Stellar(Address), Other(Symbol) }

pub trait PriceFeedTrait {
    fn base(env: Env) -> Asset;
    fn assets(env: Env) -> Vec<Asset>;
    fn decimals(env: Env) -> u32;
    fn resolution(env: Env) -> u32;
    fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData>;
    fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>>;
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
}
```

Matches the brief. The `sep-40-oracle` crate (Script3) has the same trait and
a `PriceFeedClient`. Its `mock-sep-40` contract (admin `set_data`,
`set_price(prices, timestamp)`, `set_price_stable(prices)`, `last_timestamp`)
is what Blend's own tests use and is the reference for our `mock-oracle`.

**XDR compatibility:** a `#[contracttype]` value is encoded by its type
**shape and field/variant names**, not by crate. `Asset::Stellar(addr)`
becomes `ScVal::Vec[Symbol("Stellar"), Address]`; `PriceData` becomes an
`ScMap` with keys `price` and `timestamp`. Defining these types locally with
exactly these names in soroban-sdk 30 is wire-compatible with Blend's
sdk-22 client.

---

## 8. Reflector

- Two contracts: **ReflectorPulse** (free, 5-minute updates, SEP-40 signatures)
  and **ReflectorBeam** (paid subscription; `price`, `lastprice`, `prices` take
  an extra `caller: Address` first argument). Only Pulse can be a Blend oracle
  or an adapter source without a custom client.
- Pulse public interface: `base`, `assets`, `decimals`, `resolution`,
  `price(asset, timestamp)`, `lastprice(asset)`, `prices(asset, records)`,
  plus `last_timestamp`, `history_retention_period`, `cache_size`, `version`,
  `admin`, `expires(asset)`, `extend_asset_ttl(...)`, `fee_config`, and admin
  `config`, `add_assets`, `set_price`, `update_contract(wasm_hash)`.
- **`lastprice` semantics** (`oracle/src/price_oracle.rs:232-245`): returns
  the most recent record that contains the asset, however old (up to the
  256-period history bitmask, ≈ 21 h at 5-min resolution). **No staleness
  check.** Unknown asset → `None`. The base asset always returns
  `10^decimals` (i.e. 1.0) with the latest round timestamp (`price_oracle.rs:162-172`).
- **Timestamps** are stored in milliseconds internally but **returned in
  seconds**, normalized to a multiple of `resolution` (`prices.rs:11-16`).
  `resolution()` is returned in seconds.
- `decimals` and `resolution` are per-deployment config values; read them from
  the live contract, do not hardcode.
- The Reflector admin (node multisig) can upgrade the contract
  (`update_contract`). Prices for on-chain Stellar assets come from ledger
  trades/state, so thin SDEX markets feed directly into the price, which is the
  YieldBlox failure mode.

---

## 9. Blend oracle-aggregator (reference adapter)

- Implements only `base`, `assets`, `decimals`, `lastprice` (+ admin
  `set_admin`, `add_oracle`, `add_asset`, `add_base_asset` and read-only
  getters). It does **not** implement `price`, `prices`, `resolution`,
  confirming that a Blend oracle only needs `decimals` + `lastprice`.
- `lastprice`: base and "base-like" assets return `10^decimals` with the
  **current** ledger timestamp. Other assets: walk back from the source's
  `last_timestamp()` via `price(asset, ts)` within `max_age` (6–60 min);
  optional `max_dev` (% between two consecutive prices) returns `None` on a jump.
  Prices are normalized from source decimals to the aggregator's decimals.
- Unknown asset → **panics** (`AssetNotFound`), not `None`.
- Not audited (README).

---

## 10. blend-utils

- Build: `npm run build`, then `node ./lib/v2/user-scripts/<script>.js <network> …`.
  Config from `.env`: `RPC_URL`, `FRIENDBOT_URL`, `NETWORK_PASSPHRASE`,
  `ADMIN` (secret), `WHALE` and any other named secret. Contract IDs come from
  `<network>.contracts.json`.
- Depends on `@blend-capital/blend-sdk` `v3.2.0-beta.3` and
  `@stellar/stellar-sdk` `14.0.0-rc.3`. Current npm: blend-sdk **4.0.0**,
  stellar-sdk **17.5.0** (APIs differ; e.g. some XDR enum constructors changed).

| Script | Arguments | What it does |
| --- | --- | --- |
| `deploy-pool` | `<network> <revoke-admin>` | `poolFactoryV2.deploy(...)` with constants in the file and `oracle = addressBook['oracle']`, then `queue_set_reserve` + `set_reserve` per reserve, then `set_emissions_config`. |
| `get-backstop-threshold` | `<network> <pool>` | Reads Comet balances, computes LP / BLND / USDC needed for the threshold. |
| `mint-lp` | `<network> <user> <0=BLND|1=USDC|2=both> <amount>` | Comet `deposit_single_max_in` or `join_pool`. |
| `fund-backstop` | `<network> <user> <pool> <amount>` | `backstopV2.deposit({from, pool_address, amount})`. |
| `set-status` | `<network> <admin> <pool> <status>` | `pool.set_status`. |
| `update-status` | `<network> <user> <pool>` | `pool.update_status`. |
| also | | `reward-zone-add`, `revoke-admin`, `distribute`; `testing-scripts/mock-example.ts` builds a full test environment. |

**Testnet address book** (`testnet.contracts.json` @ `b05242d`), all instances
confirmed live on 2026-12-04. Each contract's on-chain wasm was fetched with
`stellar contract fetch --network testnet` and hashed: every hash equals the
address book's `hashes` entry, and pool / backstop / factory also equal
blend-utils' `wasm_v2/*.wasm`. The deployed pool's interface
(`stellar contract info interface`) shows the same `PoolConfig` (incl.
`bstop_rate`, `status`) and `ReserveConfig` as the source in §3–4.

| Name | Contract ID | On-chain wasm SHA-256 |
| --- | --- | --- |
| poolFactoryV2 | `CDV6RX4CGPCOKGTBFS52V3LMWQGZN3LCQTXF5RVPOOCG4XVMHXQ4NTF6` | `31328050548831f63d2b72e37bcfd0bb7371b7907135755dbe09ed434d755ca9` |
| backstopV2 | `CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA` | `c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2` |
| TestnetV2 (example pool) | `CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF` | `a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e` |
| emitter | `CC3WJVJINN4E3LPMNTWKK7LQZLYDQMZHZA7EZGXATPHHBPKNZRIO3KZ6` | `438a5528cff17ede6fe515f095c43c5f15727af17d006971485e52462e7e7b89` |
| comet (BLND:USDC LP) | `CA5UTUUPHYL5K22UBRUVC37EARZUGYOSGK3IKIXG2JLCC5ZZLI4BDWDM` | `8abc28913035c07411ed5d134e6bfeab4723d97ddd4d1a22a0605d35c94d1a36` |
| cometFactory | `CDX2TKELFKHP2MWISDCXWWZ73CL7F57GHYRJAWJWNOTLNJNNM7XLT4JY` | `bf7adb09076853eb3aa569278754111d86e161e35e7dc6a984ecde2b9d6700ae` |
| oraclemock (Script3 `mock-sep-40` interface) | `CAZOKR2Y5E2OSWSIBRVZMJ47RUTQPIGVWSAQ2UISGAVC46XKPGDG5PKI` | `66c0b87b5eb481be594175d59e66ec9a9ac8945be0fec4e09f6c28bf7a1708be` |
| BLND | `CB22KRA3YZVCNCQI64JQ5WE7UY2VAV7WFLK6A2JN3HEX56T2EDAFO7QF` (issuer `GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56`) | SAC |
| USDC | `CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU` | SAC |
| XLM | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` | SAC |

In `mock-example.ts`, BLND and USDC are `new Asset('BLND' | 'USDC', admin)`:
classic assets issued by Blend's deployer key, minted with `classic_mint`.
**We cannot mint them**, so funding a backstop on the shared deployment needs
BLND/USDC from elsewhere. The repo ships the v2 wasm (`wasm_v2/pool.wasm`,
`backstop.wasm`, `pool_factory.wasm`) and `src/v2/deploy/blend.ts` to deploy a
full own stack (factory, backstop, emitter, comet with our own BLND/USDC).

---

## 11. Issuer flags, SAC, and contract balances

### 11.1 Horizon

Verified live on testnet: both `/accounts/{issuer}` and
`/assets?asset_code=…&asset_issuer=…` return

```json
"flags": {
  "auth_required": false,
  "auth_revocable": true,
  "auth_immutable": false,
  "auth_clawback_enabled": false
}
```

`/assets` records also carry `contract_id`, the asset's SAC address (e.g. Circle
testnet USDC → `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`),
and `accounts` / `balances` split into `authorized`,
`authorized_to_maintain_liabilities`, `unauthorized`.

### 11.2 SAC address derivation

`contractId = sha256( HashIdPreimage::ContractId { networkId: sha256(passphrase),
contractIdPreimage: ContractIdPreimage::FromAsset(asset) } )`, StrKey-encoded
as `C…` (blend-utils `src/v1/deploy/stellar-asset.ts`). A Soroban token is the
SAC of classic asset X iff its address equals this value for X. The analyzer
can cross-check against Horizon's `contract_id`. Confirmed: in
`@stellar/stellar-sdk` 17.5.0, `new Asset('USDC', 'GBBD47…FLA5').contractId(Networks.TESTNET)`
returns `CBIELTK6…DAMA`, identical to Horizon's `contract_id`.

### 11.3 SAC rules for contract holders (e.g. the Blend pool)

From `stellar_asset_contract/balance.rs`:

- If the issuer has `AUTH_REQUIRED`, a **contract** address with no balance
  entry is unauthorized (`is_authorized` → `!auth_required`). It cannot receive
  the token until the admin calls `set_authorized(contract, true)`.
  → The Blend pool must be authorized before anyone can supply the RWA.
- A new contract balance records `clawback = issuer has AUTH_CLAWBACK_ENABLED`
  at creation. The issuer can then claw back **from the pool contract itself**.
- Deauthorizing the pool (`set_authorized(pool, false)`) blocks every transfer
  of that token into or out of the pool: supply, withdraw, and the final
  withdrawal of seized collateral.
- Liquidators receive RWA collateral as pool positions (§5), not tokens. They
  need their own authorized trustline only to withdraw the underlying.

---

## 12. Toolchain facts

| Item | Value (2026-12-04) |
| --- | --- |
| Testnet protocol | 30 (RPC `getVersionInfo`) |
| soroban-sdk | 30.0.0, MSRV Rust 1.91.0, target `wasm32v1-none` |
| Rust stable | 1.100.1 |
| Blend v2 build | soroban-sdk 22.0.7, Rust 1.81, `wasm32-unknown-unknown` (already deployed; unaffected) |
| `@stellar/stellar-sdk` | 17.5.0 |
| `@blend-capital/blend-sdk` | 4.0.0 |
| `@stellar/freighter-api` | 6.0.1 |
| Next.js | 16.5.0 |
| TypeScript | 7.0.2 is `latest` (native compiler); we pin 6.0.x for tool compatibility |
| Stellar CLI | 30.0.1 (stellar-xdr 30.0.0) |

Verified on this machine (Windows 11, rustup GNU host `x86_64-pc-windows-gnu`):
`cargo test --workspace` passes, and `stellar contract build` produces
`aegis_adapter.wasm` and `mock_oracle.wasm` for `wasm32v1-none` with
soroban-sdk 30.0.0.

---

## 13. Design implications for AegisFi (decide before Phase 2)

**D1. `None` is not a soft failure.** Any `None` from the adapter traps every
Blend action that prices that asset, for every user holding it: borrow,
withdraw collateral, **liquidation creation and fill**, bad-debt auctions.
The brief's circuit breaker returns `None` outside `ref × (1 ± hard_band)`.
On the **lower** side this freezes liquidations exactly when a real crash
happens, which conflicts with rule 5 ("never clamp downward, let liquidations
run"). Options: (a) upper band only, no lower `None` (just `price > 0`);
(b) a much wider lower band than upper band; (c) keep symmetric and accept
frozen liquidations until the admin updates `ref_price`.
**Decision (2026-12-04): (a).** The circuit breaker is upper-side only:
`price > ref × (1 + hard_band)` → `None`. Below that, the price passes through
unchanged; only `price <= 0` → `None`.

**D2. The debt asset needs protection too.** The adapter prices **every**
pool reserve, including USDC. Borrow capacity in USDC units is
`collateral_value / p_USDC`, so pushing the USDC price **down** inflates it.
With pass-through on the downside, the bound becomes
`B_max ≤ supply_cap × p_cap × c_factor × l_factor_USDC / (ref_USDC × (1 − hard_band_USDC))`.
Options: give USDC a tight `AssetConfig` (small `hard_band`), or a
"base-like" fixed price of 1 as oracle-aggregator does.
**Decision (2026-12-04): fixed price.** An asset configured in fixed mode
returns `ref_price` (1.0 for USDC) with the current ledger timestamp, without
asking the source. The brief's bound `supply_cap × p_cap × c_factor` then holds
exactly; a USDC de-peg is an accepted risk.

**D3. Unconfigured assets.** What should `lastprice` do for an asset with no
`AssetConfig`: pass through, `None`, or panic? Since the pool's oracle is
immutable and every reserve is priced, any pass-through asset is unprotected.
Recommendation: require a config for every asset (return `None` otherwise),
and have the risk engine refuse pools with unconfigured reserves.
**Decision (2026-12-04): as recommended.**

**D4. Timestamps and staleness.** Return the **source** timestamp unchanged,
so Blend's 24 h check still applies on top of `max_age_secs`. With Reflector
Pulse (5-min resolution), `max_age_secs` of 15–60 min is realistic; the mock
oracle lets tests drive it.

**D5. Decimals.** Fix the adapter's `decimals()` to the source oracle's
decimals (read once at init); `ref_price` and all caps are in those units. All
`bps` math must use checked/i128 arithmetic (`overflow-checks = true` is set in
the release profile).

**D6. Adapter admin = pool governor.** The pool's oracle can never change, so
whoever controls the adapter (`set_ref_price`, `set_asset_config`,
`set_admin`) controls pricing for the pool's lifetime. Upgradability of the
adapter wasm and a two-step `set_admin` are worth deciding now.

**D7. Read-only path.** `lastprice` and `decimals` should do no storage
writes, no auth, no events (Blend calls them inside every health check).
(Later: D14/D15/D16 added events to `lastprice`; D15 added a `LastGood` write,
which D16 moved out of `lastprice` into `poke`. Today `lastprice` writes only
TTL, §25.) Use
`try_lastprice` on the source so a source panic becomes `None` deterministically.

**D8. Reserve setup order (Phase 4).** Deploy pool (status 6) → queue/set all
reserves immediately (no timelock in status 6) → fund backstop → `set_status`.
RWA reserve: `l_factor = 0` from the start (cannot be set later),
`supply_cap` sized from the risk engine. Authorize the pool and the liquidator
on the RWA SAC.

**D9. Testnet BLND/USDC (Phase 4).** Either deploy our own Blend v2 stack from
blend-utils' `wasm_v2` (full control, more setup) or find a source of the
shared deployment's BLND/USDC. Recommendation: own stack.

**D10. Timelocked governance (audit, 2026-12-05).** A configured asset's
config, the source oracle and the guardian change only through a queue with a
**7-day** delay (`CONFIG_DELAY_SECS`); anyone may apply after the ETA.
`set_ref_price` moves the ref at once by at most `max_ref_step_bps`
(≤ 1,000, `MAX_REF_STEP_BPS`) once per 24 h (D13 later made the interval a per-asset `min_ref_interval_secs`, default 1 h, and gave `set_ref_price` its own `ref_updater` role; §22). A **guardian** (separate single
key, set in the constructor) can pause an asset and cancel queued configs and
source changes; only the admin unpauses or cancels a guardian change. See §20.1
and `GOVERNANCE.md`. (Superseded in part: D15 removed the pause, §24; D16 lets
the guardian revoke the ref updater and bounds downward ref moves, §25.)

**D11. Confirmation window, amends D1 (audit, 2026-12-05).** D1's hard
breaker lets anyone who can push the source above the band halt liquidations
(`None` traps Blend). With `window_secs > 0`, a latest price outside
`[ref × (1 − low_band), ref × (1 + hard_band)]` is replaced by the newest
in-band record no older than the window (read through the source's
`prices()`), clamped to the cap. With no such record: above → `None`; below →
the price passes (a real fall, confirmed). `window_secs = 0` is D1 exactly.
See §20.2.

**D12. Downward bound: measured, not enforced (2026-12-05).** `B_max` bounds
only the upward side. A borrower with HF ≥ 1 / (1 − low_band) at the fair
price can only be liquidated by a push below the lower band held for the
window (D11). The risk engine checks whether one net push to each depth costs
≥ k × what the liquidator then takes from such borrowers (Blend lot sizing).
It reports the result (`DOWNWARD_BOUND` / `DOWNWARD_UNBOUNDED`) but changes
neither `supply_cap` nor `low_band`: pushing a thin market down costs almost
nothing net (USTRY: $0, the empty XLM pair), so an enforced rule would set
`supply_cap` to about 0. A real downward guarantee needs a price input
independent of the market (§21.7).

---

## 14. Phase 1: market data, Reflector on mainnet, SAC admin

The analyzer (`packages/analyzer`) reads mainnet and testnet **read-only**.
Facts it depends on:

### 14.1 Horizon market endpoints (stellar-horizon `4e13b1b`)

- **`/order_book?selling_*&buying_*`** (`internal/db2/history/orderbook.go`):
  `price` is always **counter per base** (bid prices are inverted from the
  offer). **Ask `amount` is in the base asset; bid `amount` is in the counter
  asset** (a bid is an offer selling the counter), so base units of a bid are
  `amount / price`. Only SDEX offers: **classic liquidity pools are not in the
  order book.** `limit` ≤ 200 levels per side.
- **`/trade_aggregations`** (`internal/db2/history/trade_aggregation.go`):
  built from `history_trades`, which holds SDEX **and** classic AMM trades.
  Allowed resolutions: 1 min, 5 min, 15 min, 1 h, 1 d, 1 w. `start_time` is
  rounded **up** and `end_time` **down** to the resolution, so a 7-day window
  at 1 h covers full UTC hours only (≤ 168 buckets, one page at `limit=200`).
  `timestamp` and `trade_count` are int64 values encoded as strings.
- **`/liquidity_pools?reserves=CODE:ISSUER`**: classic constant-product pools,
  reserves as `{asset: "native" | "CODE:ISSUER", amount}`. **Soroban AMMs**
  (Soroswap, Aquarius, Phoenix, ...) are not on Horizon.
- **`/assets`**: `contract_id` is present **only once the SAC is deployed**;
  `accounts`/`balances` split into authorized / authorized-to-maintain-liabilities
  / unauthorized, plus `contracts_amount`, `liquidity_pools_amount`,
  `claimable_balances_amount`.

### 14.2 Reflector on mainnet (Pulse, verified by simulation)

| Contract | `base()` | `decimals()` | `resolution()` | Quotes USTRY? |
| --- | --- | --- | --- | --- |
| `CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M` (Stellar DEX feed) | `Stellar(CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75)` = **USDC SAC** | 14 | 300 s | yes |
| `CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN` (external feed) | `Other(USD)` | — | — | no |
| `CBKGPWGKSKZF52CFHMTRR23TBWTPMRDIYZ4O2P5VS65BMHYH4DXMCJZC` (FX feed) | `Other(USD)` | — | — | no |

- The feed that prices USTRY is denominated in **USDC, not USD**, with **14
  decimals**. Its USTRY price comes from Stellar DEX activity, i.e. the same
  thin SDEX market the analyzer measures (§14.5).
- `lastprice(Stellar(USTRY SAC))` returned a price 134 s old: timestamps are
  seconds, aligned to the 300 s resolution (§8).

### 14.3 The SAC admin can be someone other than the issuer

- SAC instance storage holds `METADATA` (`decimal`, `name` = `CODE:ISSUER`,
  `symbol`), `Vec[Admin]` → `Address`, and `Vec[AssetInfo]` →
  `AlphaNum4 | AlphaNum12 { asset_code (NUL-padded), issuer (32 raw bytes) } | Native`.
  The admin defaults to the issuer and can be moved with `set_admin`.
- SAC `set_authorized`, `clawback` and `mint` require the **SAC admin's** auth.
  For balances held **by contracts** (the Blend pool, any Soroban holder) these
  SAC functions are the only way to freeze or claw back, so the party that can
  freeze or claw back the pool's collateral is the SAC admin. The issuer key
  keeps its classic powers (trustline flags, Clawback op) over `G...` accounts.
- **USTRY (mainnet):** SAC `CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR`,
  admin is a **contract**, `CDK6R5M46U5ZRCLCOGFJ2V3KG34OXB5LAROWQIPOU6A5IYCTGA6VCXQ6`
  (wasm `fb3b52caecc69149fa8e7b5b7f031bbdf1feae5df01987eb1643cc58e896d323`).
  Its code decides who can freeze or claw back USTRY held by a Blend pool. The
  analyzer reports this as `SAC_ADMIN_NOT_ISSUER`; that contract has not been
  reviewed.

### 14.4 stellar-sdk 17.5.0 and RPC

- `JSON.stringify` of an XDR value yields SEP-51 style JSON (snake_case keys,
  `{symbol}`, `{vec}`, `{map}`, `{u32}`, `{string}`, `{bytes: hex}`,
  `executable: "stellar_asset" | {wasm: hash}`). NUL is written as the two
  characters `\0`. The classic accessors (`entry.contractData()`) and
  `xdr.ContractDataDurability.persistent()` no longer work; the analyzer gets
  the instance key from `new Contract(id).getFootprint()` and walks the JSON.
- Read-only contract calls: `simulateTransaction` with an unfunded random
  source account (`new Account(Keypair.random().publicKey(), '0')`) works; no
  account lookup is needed.
- Mainnet RPC default: `https://mainnet.sorobanrpc.com`, which answered
  `getLedgerEntries` and `simulateTransaction` on 2026-12-04 (override with
  `RPC_URL_MAINNET`).

### 14.5 USTRY snapshot (mainnet, 2026-12-04 13:32 UTC)

From `packages/analyzer/examples/ustry-mainnet.json`:

| Item | Value |
| --- | --- |
| Issuer flags | `auth_required` false, `auth_revocable` **true**, `auth_clawback_enabled` **true**, `auth_immutable` false |
| Issuer signers | master key weight 0, 5 signers, thresholds 3/3/3; home domain `etherfuse.com` |
| Supply | 10.10 M circulating, 1,173 holders, 1.07 M held by 76 contracts |
| Look-alikes | 10 other issuers use the code `USTRY` (this one has the most holders) |
| SDEX USTRY/USDC | mid $1.0836, spread 0.25 %; bids $60.7 k within −1 %, $263 k within −2 %, almost nothing more down to −25 % |
| SDEX USTRY/XLM | spread 136 % (bid 5.10 XLM, ask 27.0 XLM) |
| SDEX asks | $277.7 k within +1 %, then **< $0.3 k more up to +900 % (10×)**; book not truncated |
| 7-day volume | $6,628 in 11,662 trades (USDC + XLM pairs) |
| Classic AMMs | 45 pools, $123 priced TVL |
| Reflector DEX | $1.0798, 134 s old, −0.35 % vs SDEX mid |

The ask side is the YieldBlox shape: one wall near the price and almost nothing
behind it. On SDEX alone, about $278 k of buying moves the book price to 10×.
How Reflector turns trades into its price, and so the real manipulation cost,
is Phase 3 work.

---

## 15. Phase 2: what the contracts implement

### 15.1 AegisFi adapter (`contracts/aegis-adapter`)

- `__constructor(admin, source_oracle)` reads `decimals()` from the source
  once and fixes it (D5); more than 18 → `InvalidSourceDecimals` (#3).
- `AssetConfig { mode: Guarded | Fixed, ref_price, cap_bps, hard_band_bps, max_age_secs }`.
  `mode` is an addition to the brief's four fields, for D2.
  - Guarded: `ref_price > 0`, `cap_bps <= hard_band_bps`,
    `0 < max_age_secs < 86_400`, and `ref × (10_000 + hard_band_bps)` must fit
    in i128. Fixed: `ref_price > 0` and the other three fields must be 0.
    Anything else → `InvalidConfig` (#1).
- `lastprice`: see the crate docs and README. All price math is done as
  `price × 10_000` against `ref × (10_000 + bps)` with checked i128; an
  overflow returns `None` (fail closed). The cap price is
  `floor(ref × (10_000 + cap_bps) / 10_000)`.
- The source is called with `try_lastprice`: a source that panics, returns
  the wrong type or is missing gives `None`, never a trap inside the adapter (D7).
  `lastprice` writes nothing except TTL extensions and emits no events.
  (As of Phase 2. Since D14–D16 it emits `price_below_band`,
  `price_above_band`, `price_capped`; it still writes only TTL, §25.)
- `price(asset, ts)` and `prices(asset, n)` are bounded the same way
  (circuit breaker and cap, no staleness check); records that trip the
  breaker are dropped from `prices`. `assets()` lists the configured assets
  (D3). `base()` and `resolution()` come from the source.
- Admin: `set_asset_config`, `set_ref_price` (`AssetNotConfigured` #2 for an
  unknown asset), `set_admin`, `accept_admin`. Each needs auth and emits
  `asset_config_set`, `ref_price_set`, `admin_proposed` or `admin_set`.
- At most `MAX_ASSETS` = 64 configured assets (the list is in instance
  storage, loaded on every call); one more → `TooManyAssets` (#4).
- `price(asset, ts)` with `ts` after the ledger time → `None`; source records
  timestamped in the future are never returned by `price`/`prices` (audit).

### 15.1a D6 decided (audit, 2026-12-04): two-step admin, multisig

- `set_admin(new)` (current admin's auth) only stores `pending_admin` and
  emits `admin_proposed`. `accept_admin()` needs `pending_admin`'s auth,
  makes it admin, clears it and emits `admin_set`. Without a proposal →
  `NoPendingAdmin` (#5). A new proposal replaces the pending one; the
  current admin keeps every right until the transfer is accepted. A mistyped
  address therefore cannot take over or brick the adapter.
- The admin key can move `ref_price` (and switch modes) at will, so the
  `B_max` bound holds only while the admin is honest. On testnet the admin is
  an M-of-N classic account (master weight 0, N signers of weight 1, all
  thresholds M), set up by `scripts/testnet/src/multisig-admin.ts`.
- Verified from soroban-env-host 30.0.1: a classic account's `require_auth`
  is met by signatures worth its **medium** threshold (`src/auth.rs:106-109`;
  `builtin_contracts/account_contract.rs:185-258`, at most 20 signatures,
  signers of weight 0 rejected). When the account is the transaction source,
  the transaction signatures stand in for it (`auth.rs:111-115`).
- Still no upgrade function: the adapter wasm is immutable. A change means a
  new adapter and, because a Blend pool's oracle is immutable, a new pool.

**YieldBlox replay and the brief.** The brief expects the adapter to return
the cap price when the source jumps 100×. With the circuit breaker that only
happens if `hard_band >= 9_900 %`. With a typical band (50 % in the tests) the
100× price returns `None`, so Blend reverts every borrow against the asset.
Both cases are tested: the wide band gives 1.071 USD and
13,003 × 1.071 × 0.80 = 11,140.97 USDC of borrowing; reading the source
directly allows 13,003 × 105 × 0.80 = 1,092,252 USDC.

### 15.2 Mock oracle (`contracts/mock-oracle`)

- `__constructor(admin, base, decimals ≤ 18, resolution > 0)`, full SEP-40
  read interface, `set_price(asset, price, timestamp)`, `set_admin`, `admin`.
- Unlike Script3's `mock-sep-40`, prices are written per asset with an
  explicit timestamp, stored as given (not rounded to `resolution`).
  An equal timestamp replaces the last record and an older one is rejected
  (`TimestampNotIncreasing` #1). Any price is accepted, including 0 and
  negative values, so tests can feed bad data. 64 records per asset;
  `prices` returns the newest first, like Reflector.

### 15.3 Build and test notes

- Wasm (`stellar contract build`, soroban-sdk 30.0.0, `wasm32v1-none`,
  2026-12-04, after the audit): `aegis_adapter.wasm` 14,716 bytes, SHA-256
  `30ac14a5a3a1bc818ba30a111b18471f41872a2cb9621baf36574ed36aa73c78`;
  `mock_oracle.wasm` 7,202 bytes, SHA-256
  `c6f15d9d6300ee295a0981b37264ce825cbf74e283c39ae62f0addbc2ed6a3e1`.
- The adapter's tests load `mock_oracle.wasm` with `contractimport!`, so the
  adapter and the mock exchange `Asset` and `PriceData` as XDR between two
  separately compiled contracts, as with Reflector. A crate dependency on the
  mock does not link on Windows GNU: its native cdylib exceeds the PE export
  table ("export ordinal too large"). Build the wasm before `cargo test`.

### 15.4 Testnet deployment (2026-12-04, protocol 30)

`scripts/testnet/src/deploy-oracles.ts`, admin
`GAW4WSPRFZ4SHUSJ3PUDSRWDREJTNDFQ3H6EHZ76XYR6F3G73MFATCEX` (testnet key in `.env`):

| Contract | Address | Wasm hash | Constructor |
| --- | --- | --- | --- |
| mock-oracle | `CDTOB35WAXPPXETTHZ7MCFAHYP6677H7ABZL3TZHWUJ3G6R2N7JW3BZY` | `c6f15d9d…2ed6a3e1` | `(admin, Other(USD), 14, 300)` |
| aegis-adapter | `CAV4MT5HSEKFS2E2HW7OJUM4TH4CTPE6DGTBEO7ISA3TPPQASBYT7TOH` | `30ac14a5…2aa73c78` | `(admin, mock-oracle)` |

Read back from the chain after deploy: both `admin()` equal the admin,
`decimals()` 14 on both (the adapter took it from the mock), `base()`
`Other(USD)` on both, `source_oracle()` = mock, `assets()` = `[]`,
`lastprice(Other(XLM))` = `None` (D3), on-chain wasm hashes equal the local build.
No `AssetConfig` is set yet.

Redeployed after the audit (2026-12-04, `deploy-oracles.ts --force`; the
first instances `CDQ32U3J…7S6JEMH` / `CBHTD3AJ…D5BUH6` ran the single-step
admin wasm `a3e4943b…` and are abandoned). Then `multisig-admin.ts`:

- Multisig `GCL2ZX4IDJ4OTZOD6R63MM4QAJXOU2EE6DCMHLZNXM5Q2AH2AK7WPGAY`: master weight 0, 3 signers of weight 1, thresholds 2/2/2
  (checked on Horizon). Tx `aa4cdb78…155352ea2`.
- `set_admin(multisig)` by the deploy key (tx `7bbe042f…0d62dd3f`), then
  `accept_admin()` with the multisig as source, 2 of 3 signatures
  (tx `3f790deb…0d3fb86945`). Read back: `admin()` = multisig,
  `pending_admin()` = `None`.
- Negative check: the same account signing with 1 key was refused by the
  network (`tx_bad_auth`), nothing changed.
- Re-running `deploy-oracles.ts` reuses both contracts with the multisig as
  the adapter's admin.

stellar-sdk 17.5.0 deploy API used:
- `Operation.uploadContractWasm({ wasm })`: the return value is the 32-byte
  wasm hash, which matches SHA-256 of the file.
  `rpc.Server.getContractWasmByHash(hash, 'hex')` throws when the code is not
  installed, which is how the script skips a re-upload.
- `Operation.createCustomContract({ address, wasmHash, salt, constructorArgs })`
  runs `__constructor` in the same transaction and returns the contract address.
- `xdr.ScVal` is a tagged union in v17 (`{ type, u32 }`); there is no
  `.switch()`. Use `scValToNative` or the SEP-51 JSON to inspect values.

## 16. Phase 3: risk engine

### 16.1 Risk card 1.1.0 (analyzer)

Additive changes the engine needs: `markets.pairs[].levels` (raw SDEX book,
price in quote per token, amount in tokens, up to 200 levels per side),
`markets.pairs[].hourly` (Horizon trade aggregations: `avg` = VWAP, `close`,
volume) and `markets.summary.volatility` (USD pair only: log returns of hourly
VWAP, variance per hour = Σr² / hours covered, daily = hourly × √24; null below
24 returns). The engine refuses cards older than 1.1.0.

### 16.2 Model choices

- **ref_price:** NAV if given, else the lower of oracle and SDEX mid.
- **Cap:** must leave room for normal upward moves over one ref update
  interval (`z·σ·√Δ` + NAV drift + half spread + market above ref), within
  config min/max. **Hard band:** `max(min, multiple × cap)`.
  **max_age:** `multiple × source resolution`.
- **Manipulation:** the oracle may read any single venue, so the cost is the
  cheapest venue. On SDEX, the cost to print a trade at price P is the asks
  below P; past them, two own offers print at P for fees only. Net cost =
  USD paid − tokens bought × ref. Gain = what borrowing at the capped price
  extracts above the stressed fair value of the collateral,
  `S × max(0, p_cap × c − ref × (1 − z·σ·√Δ))`.
- **c_factor guard:** `c ≤ (1 − stress drop − margin) / (1 + cap)` makes that
  gain 0, so the rule holds even where a venue costs nothing to move.
- **Downward pushes** pass through the adapter (D1); their cost is reported,
  the gain from forced liquidations is not modelled (Phase 5).

### 16.3 USTRY finding (mainnet, 2026-12-04 14:26 UTC)

The USTRY/XLM SDEX pair had its best bid at 5.10 XLM (≈ $0.58) and best ask at
27 XLM (≈ $3.06): any price in between can be printed for fees only, and the
classic AMMs move for cents. If Reflector's USTRY price reads those markets,
the source can be pushed to the cap or above the hard band (None, which halts
the asset) essentially for free. Which markets Reflector uses for USTRY is
**not verified**; the engine reports this as `CHEAP_VENUE`,
`BREAKER_CHEAP_TO_TRIP` and `DOWNWARD_CHEAP`. Pushing the USDC pair to the cap
costs ≈ $268,700 gross (≈ $1,000 net).

## 17. Phase 4: end-to-end testnet pool

### 17.1 D9 decided: our own Blend v2 stack

The shared deployment's BLND/USDC are issued by Blend's key (§10), so the
backstop could not be funded there. `scripts/testnet/src/setup-pool.ts`
deploys its own stack, following blend-utils `mock-example.ts` /
`deployBlend` (b05242d): BLND and USDC as classic assets issued by our admin
key, a comet factory + BLND:USDC 80/20 comet (seeded 1,000 BLND + 25 USDC,
controller burned), emitter, pool factory and backstop. The wasm is vendored
in `scripts/testnet/wasm/blend/` and every SHA-256 equals both blend-utils and
the shared testnet deployment (§10). blend-utils itself is not run (it pins
stellar-sdk 14 rc); its call sequence is reproduced with stellar-sdk 17.

Signatures used, read from the wasm (`stellar contract info interface`) and
blend-contracts-v2 `0bf9b74`:

- comet factory `init(pool_wasm_hash)`, `new_c_pool(salt, controller, tokens, weights: Vec<i128>, balances: Vec<i128>, swap_fee: i128) -> Address`;
  comet `join_pool(pool_amount_out, max_amounts_in, user)`, `set_controller`, `get_tokens`, `get_controller`.
- emitter `initialize(blnd_token, backstop, backstop_token)`, `get_backstop()`.
- pool factory `__constructor(PoolInitMeta { backstop, blnd_id, pool_hash })`.
- backstop `__constructor(backstop_token, emitter, blnd_token, usdc_token, pool_factory, drop_list)`
  (**blnd before usdc**; blend-utils' SDK names the fields in another order),
  `deposit(from, pool_address, amount) -> shares`, `pool_data(pool) -> PoolBackstopData { blnd, usdc, tokens, shares, q4w_pct, token_spot_price }`.
- pool `submit(from, spender, to, Vec<Request { address, amount, request_type }>)`;
  `RequestType` 0 supply, 1 withdraw, 2 supply collateral, 3 withdraw collateral,
  4 borrow, 5 repay (`pool/src/pool/actions.rs:23-34`). `propose_admin` /
  `accept_admin` (`contract.rs:369-390`), `get_admin`.
- Backstop threshold, exact source (`backstop/src/backstop/pool.rs:105-122`):
  `(blnd / 1e7)^4 × (usdc / 1e7) ≥ 1e25` with saturating multiplication (§6
  gives the same condition). blend-utils' 50,001 LP gives
  500,010^4 × 12,500 ≈ 7.8e26.
- The backstop's address is derived before it exists
  (`sha256(HashIdPreimage::ContractId(network id, deployer, salt))`) so the
  emitter can be initialized with it; the deployed address is checked
  against the derived one.
- SAC: the issuer can `transfer` its own asset (the comet seed comes from the
  admin/issuer this way) and `mint`; `set_authorized(addr, true)` works for
  both a contract (the pool) and a G account (trustline flag).

### 17.2 Run (2026-12-04, protocol 30)

| Contract | Address |
| --- | --- |
| Pool "AegisFi RWA" (oracle = aegis-adapter) | `CAQFEGVLO2FTMEBY4N5XIM2DPJNCIYYCCWZIQ3Z36EFXIK4ZJUFTYWDY` |
| AEGRWA SAC (mock RWA, issuer flags required + revocable + clawback) | `CCGVYV5B3IB7QX73T2FUWVGB2XUA32C2PDIKIE2IHSHG6TQN5TJF33WO` |
| BLND SAC (ours) | `CACX5OZ4VDLFVTXQUHF6YTJBU2BYDIULUDG45QJFJD4XSPTBP4LFA3XP` |
| USDC SAC (ours) | `CB7LSXPDAUPX735OLJ2YBBXRM7Q64NWEZJA6BEZWFBWJC5EGJ6YUUL4Z` |
| Comet BLND:USDC 80/20 LP | `CDMGDJO6O4I2LI7RRI6NIA4FKS4H3MK3AJRX6DMZ2GUUTGRWERNUBLDT` |
| Comet factory | `CAJ7NTYD5GTDXHN2RS3IYSYF5ZFHJ7NQSJIMLI76BXBJZXBSUMUJBKKZ` |
| Emitter | `CCVJZKA2EIMXXIIFTHKEDY6IRRC5LW4ZGP2QYL7AX4YNWIG6SR4PLLFC` |
| Pool factory | `CC4U6X26T5NPTJG6DWHOOS5Y4HERI4574CHUCY7EQ5TQUPIULQFLGCME` |
| Backstop | `CCJALFWAUFIIT2FAPPVQR6Z426TUYFPCYCBQ3XZV5LIOBZVM4SLWB7ZM` |

Steps, each verified by reading the chain back:

1. Issuer flags `auth_required`, `auth_revocable`, `auth_clawback_enabled`
   (Horizon); SAC admin = issuer.
2. Mock oracle price = the risk engine's ref price 107980193809335 (1.0798)
   at the latest ledger close time (a local clock ahead of the ledger would
   make the adapter return `None`).
3. Adapter: AEGRWA `Guarded` (ref, cap 200 bps, band 2000 bps, max age 900 s)
   and USDC `Fixed` 1.0, signed by the 2-of-3 multisig.
4. Pool deployed in status 6 with `oracle = adapter`, `min_collateral` 2e16
   (200 USD), `bstop_rate` 0.1, `max_positions` 4.
5. Reserves (no timelock in status 6): USDC index 0 (util 0.4, max_util 0.5
   from the engine; c 0.95, l 1.0, rates from blend-utils), AEGRWA index 1
   (the engine's config: c 0.81, l 0, supply_cap 250,000). Read back field
   by field.
6. Whale mints 50,001 LP and deposits it; threshold met.
7. `set_status(0)`; status read back 0.
8. `set_authorized(pool)` and `set_authorized(liquidator)` on the AEGRWA SAC.
9. Lender supplies 100,000 USDC. Borrower (authorized, 10,000 AEGRWA)
   supplies collateral and borrows 5,000 USDC through the adapter's price.
   HF = 1.7492791 (exact bigint, Blend's formula). B_max = 250,000 × 1.10139797685521
   × 0.81 = 223,033.09 USDC, equal to the risk report.
10. Pool admin → multisig (`propose_admin` by the deploy key, `accept_admin`
    signed 2-of-3). **Audit finding:** the pool admin can, after the 7-day
    timelock, raise the RWA reserve's `c_factor` or `supply_cap`, so the B_max
    bound depends on the pool admin as much as on the adapter admin.

An earlier run (before the Phase 4 audit) built pool `CBDUG3RO4KM6JECAYVILFQRNP3JHPL3NH3DLLFITCDDC4VY43D4T4QJ6` with the same
tokens; it is abandoned (its admin was also moved to the multisig, it still
holds the borrower's first 5,000 USDC loan).

### 17.3 Not from the risk engine

`USDC_RESERVE_BASE` (USDC c_factor 0.95, l_factor 1.0, interest-rate curve,
supply cap), `bstop_rate` 0.1 and `max_positions` 4 are constants in the
script: the engine recommends only util and max_util for the debt reserve.
The engine runs on the USTRY mainnet card, standing in for the mock RWA,
which has no market.

## 18. Phase 5: simulator

### 18.1 Adapter parity

`packages/simulator/src/adapter.ts` copies `contracts/aegis-adapter/src/lib.rs`
function by function (`scaled_limit`, `cap_price`, `bound_price`,
`check_price`, `validate`, `lastprice`) with bigint and Rust's i128/u64 ranges;
an i128 overflow returns `null` where the contract's checked math returns
`None`. Blend's own load check (pool.rs:119-131: `None` reverts, older than
24 h or `<= 0` is `InvalidPrice`) is `blendLoadPrice`.

Parity is pinned by vectors the contract itself produces: test
`parity::adapter_vectors_match_the_fixture` (contracts/aegis-adapter/src/test.rs)
runs 2,490 `check_price` cases (7 named configs × 14 edge prices × 5 edge
timestamps, plus 2,000 seeded random ones), 680 `lastprice` calls through the
deployed test contract (Guarded and Fixed configs, an unconfigured asset, no
source price) and 218 `set_asset_config` validations. It writes
`packages/simulator/test/fixtures/adapter-vectors.json` when
`AEGIS_WRITE_VECTORS=1`, and otherwise fails if the committed file differs.
`test/adapter-parity.test.ts` replays every vector through the TS copy. A
change to the adapter therefore breaks `cargo test` until the fixture is
regenerated, and the TS tests until the copy matches.

### 18.2 Model

- Pool: the risk report's RWA reserve (c_factor 0.81, supply_cap 250,000),
  USDC `max_util` 0.5, pool size 1,000,000 USD, adapter config (ref
  1.07980193809335, cap 2 %, band 20 %, max age 900 s). USDC is Fixed at 1
  (D2), l_factor of the debt asset 1.
- Portfolio: 50 positions × 4,000 tokens, health factor evenly spread over
  [1.05, 2.0] at the reference price; debt 118,819.82 USD. 50,000 tokens of
  supply cap are left for an attacker.
- Liquidation (Blend v2, §5): HF < 1 at the oracle price. The liquidator takes
  all collateral and sells it into one shared ladder built from the card (SDEX
  bids + classic AMM curves, `liquidationLadder`), worst position first, each
  sale consuming depth. Blend's auction lowers the bid until the lot pays, so
  repaid = min(debt, proceeds / (1 + margin)), margin 1 %. The rest is bad
  debt. An auction with no proceeds is unfilled: its whole debt is bad debt.
- Backstop: the Phase 4 deposit, 500,010 BLND (valued at 0.10 USD) + 12,500.25
  USDC = 62,501.25 USD. Coverage = min(1, backstop / bad debt), 1 without bad
  debt.
- Push cost: `costToPushUp` from the risk engine, cheapest single venue, net of
  the tokens bought. The USTRY book has almost no asks above the price, so
  pushing it 10× costs about 24 USD and 100× about 134 USD.

### 18.3 Scenarios and results (USTRY report, 2026-12-04)

| Scenario | Model | Result |
| --- | --- | --- |
| Price −5/−15/−30 % | gap move, source honest and fresh | 1/7/20 liquidated; bad debt 0/0/1,128.84. Adapter = raw (D1: downward moves pass). |
| Oracle stale 6 h | source stuck at t = 0, market falls 15 % linearly, feed resumes at 6 h; hourly rounds | Adapter: `None` from 900 s, so liquidations, borrowing and collateral withdrawal stop for 20,700 s (up to 5 positions under water and blocked), then all 7 liquidate at once without bad debt. Raw: the stale price passes Blend's 24 h check, nothing is liquidated until it resumes, borrowing stays open at the stale price (no edge here: 1.0798 × 0.81 < 0.918). |
| Pump 10×/100× | attacker fills the remaining cap (50,000 tokens), borrows the max, abandons after the price returns | Adapter: above the band → `None`, borrow 0. Raw: 381,180 USD (pool to `max_util`), bad debt 327,615, coverage 19 %. Band edge (1.2×, capped): borrow 44,607 = 50,000 × 1.1014 × 0.81 ≤ B_max, liquidated without bad debt, no profit. |
| Liquidity −80 % | depth × 0.2 at −15 % and −30 % | −15 %: no change (the book has a ~243k-token bid wall within 0.2 % of ref). −30 %: bad debt 21,346 vs 1,129. |
| Issuer freeze | SAC `set_authorized(pool, false)` | Temporary: nothing moves, no loss. Permanent or clawback: all 118,820 USD of debt is bad, coverage 53 %. The oracle plays no part (priced by h_iss). |
| YieldBlox | 13,003 tokens, source 100 × 1.05, c 0.80, pool liquidity = the reported 1,000,196.70 | Raw: 1,000,196.70 borrowed (theoretical 1,092,252, same as the contract test), bad debt 986,679. Adapter band 50 %: 0. Band 10,000 % (cap only): 11,140.97 = 13,003 × 1.071 × 0.80 (contract test: 111,409,704,000 at 7 decimals). |

### 18.4 Limits

- One-round gap moves: no liquidation on the way down. This is the worst case
  for bad debt, except in the stale scenario, which runs hourly.
- Liquidators sell everything at once into today's book, scaled; the book does
  not refill within a round. Unsold collateral fetches nothing.
- Interest, Blend's auction timing (the bid steps per block) and backstop
  slashing mechanics are not modelled; coverage is a ratio, not a payout.
- BLND's USD price is an assumption in `sim-config.json`.

### 18.5 Phase 5 audit (2026-12-04)

- `lib.rs` was not changed in Phase 5 (only tests and rustfmt). Its price
  math is fully checked (`checked_mul` / `checked_add`, `?` → `None`), admin
  functions all `require_auth`, and a trapping source becomes `None`; each is
  covered by existing contract tests.
- **Fixed, mirror domain:** the TS copy accepted values the contract's types
  cannot hold (negative or fractional bps, bps > u32, ref_price outside i128,
  max_age outside u64, negative timestamps). A report with `cap_bps: -100`
  would have been simulated with a cap below ref. Now `validateConfig` returns
  false for them (`isRepresentable`) and the price functions throw
  `RangeError` instead of returning an answer the contract never could.
- **Fixed, report and config inputs:** `decimals ≤ 18`, `0 < max_util ≤ 1`,
  `supply_cap > 0`, `maxBorrowUsd` present; both YieldBlox adapter configs
  must pass `validateConfig`; the 2-decimal check on the YieldBlox ref price
  tolerates float error (1.13 was rejected).
- **Changed, not a bug:** the pump's band-edge variant now uses the exact
  last accepted price, `floor(ref × (1 + band))`. The float factor gave the
  same price for every band 1–5,000 bps, since `round(factor × 1e9)` is exact
  for 4-decimal bands.
- **Fixed, reporting:** `secondsWithoutPrice` cannot go negative when the
  stale window is shorter than `max_age_secs`.
- **Tests added:** every clamped parity vector must equal `capPrice`, which
  pins `capPrice` to the contract; domain rejection; band edge for odd refs and bands;
  report range checks; CLI stdout and `--help`. Simulator: 75 tests.

## 19. Phase 6: web app

### 19.1 Architecture

- Next.js 16.5.0 (App Router, Turbopack), React 19.3, `@stellar/freighter-api` 6.0.1,
  stellar-sdk 17.5.0. The workspace packages are loaded from `dist/` as
  `serverExternalPackages`, so their `import.meta.url` config lookups keep working.
  They run only on the server; the browser gets JSON.
- The browser sends the risk card, the assumptions and the edits. The server
  recomputes the recommendation from the card on every call (`/api/params`,
  `/api/simulate`, `/api/setup/plan`). A report built in the browser is never used.
  The card itself is not signed or re-read from the chain: whoever drives the
  browser can edit it, so the recommendation is only as good as the card the
  user supplies. This protects against a tampered report, not a tampered card;
  the deployed parameters are what the user's own wallet signs.
- Edits are checked with the risk engine's `reserveConfigErrors` and
  `adapterConfigErrors`, which are the pool's and adapter's own limits. Screen 2
  also warns when an edit goes past a safety rule: `c_factor` above the
  manipulation limit, supply cap above the recommendation, `max_age` over 15 min,
  or a change to an adapter value that only the multisig can make.
- The simulator's synthetic portfolio is shrunk to fit the edited pool, staying
  within 80 % of the supply cap and 80 % of lendable USDC (`fitSimConfig`). The
  screen tells you when this happens.

### 19.2 Wallet flow

`/api/setup/prepare` builds one operation per step (`operationFor`), runs
`prepareTransaction` (simulation, footprint, fee) and returns the XDR. The wallet
signs it. `/api/setup/submit` accepts only testnet transactions that carry at
least one signature, then sends them and polls for the result.

- **Freighter 6:** `isConnected()`, `requestAccess()`,
  `getNetworkDetails()` (the passphrase must be testnet's),
  `signTransaction(xdr, { networkPassphrase, address })` → `{ signedTxXdr, error }`.
- **Local test signer (`/api/dev-sign`):** needs `AEGIS_WEB_DEV_SIGNER=1`, a
  `NODE_ENV` other than production, and a localhost request. It signs only
  transactions whose source is its own key (`WEB_DEV_SIGNER_SECRET`).

### 19.3 Service steps

Two steps need keys the wallet does not hold.

- **`fund-lp`:** BLND/USDC are our own classic assets (D9). The admin mints
  them, the whale joins comet, and 50,001 LP go to the wallet.
- **`authorize`:** `set_authorized(pool, true)` on the AUTH_REQUIRED RWA, signed by
  the issuer. It runs only if `pool_factory.is_pool(pool)` is true and the pool's
  `get_config().oracle` is the adapter, so the issuer key cannot be used to
  authorize an arbitrary address.

Both need `AEGIS_WEB_TESTNET_SERVICES=1` and a localhost request on a server
bound to 127.0.0.1. Like every POST, the request must be a same-origin JSON
request (§19.6).
`isLocalRequest` checks both the URL host and the `Host` header against
loopback. Error responses replace any `S…` secret key with a placeholder.

### 19.4 Demo run (2026-12-04, protocol 30)

The run used the built-in browser and the local test signer
(`GATEHE2OSX2QV2FPPOKYU7ERXH6PWNLGAYXCXQU4HCA2RP3TO7F7JFD7`).

- **Screen 1:** live mainnet USTRY gives ELIGIBLE WITH CONDITIONS.
- **Screen 2:** `c_factor` 0.81, supply cap 250k, B_max $223,039. With
  `c_factor` 0.95, B_max is $261,589 and a warning appears. `max_util` 0.3
  (< util) is an error, and the Next button is disabled.
- **Screen 3:** YieldBlox gives 1,000,196.70, 0 and 11,140.97 USDC.
- **Screen 4:** all 10 steps succeeded. The pool is
  `CBY6NMMS6JO3REVNCYFZPA5GSTUW4SV5RGIIMHOWZAQPJPENJNE3KS2L`.

Checked independently on chain:

- status 0
- `get_config().oracle` = adapter
- `is_pool` = true
- `get_admin` = the signer
- RWA authorized for the pool

### 19.5 Limits

- **Freighter: tested end to end (§19.7).** The automated test replaces only
  the extension. The real extension (Varial, Freighter's store item) was also
  run once by hand.
- **Single-key admin.** The pool's admin is the connected wallet. For a real
  pool, make it the multisig (Phase 4 audit), since the admin can raise
  `c_factor` and `supply_cap` after the timelock.
- **Adapter config is not set here.** The adapter belongs to the adapter's
  multisig admin. Screen 4 shows when the on-chain config differs from screen 2.
  In the demo, the adapter's on-chain `ref_price` differs from the live USTRY
  reference.
- **UI language.** The UI is in English, matching the engine's rationale texts.

### 19.6 Phase 6 audit (2026-12-04)

The adapter contract (`lib.rs`) was not changed in Phase 6: its last change is
from Phase 5, whose audit (§18.5) covers authorization and checked arithmetic.
The web app only reads `asset_config` from it. The risks were in the web
server, which holds testnet signing keys.

- **Fixed, CSRF on the signing routes.** Any web page the user had open could
  POST a `text/plain` body (no CORS preflight) to `http://localhost:3000/api/setup/service`
  or `/api/dev-sign`. The browser sends `Host: localhost`, so `isLocalRequest`
  passed. That page could make the project's admin mint and send LP to an
  address it chose, or run the issuer's `set_authorized`. Now every POST body
  must be `application/json`, which forces a preflight this app never answers.
  `Sec-Fetch-Site` and `Origin`, when present, must also be same-origin
  (`assertSameOrigin` in `lib/server/http.ts`).
- **Fixed, server reachable from the LAN.** `next dev` listened on `0.0.0.0`.
  The local check only compares host names, which a LAN client can send as
  `Host: localhost`. `dev`, `start` and `.claude/launch.json` now bind
  `127.0.0.1`. Checked: `netstat` shows `127.0.0.1:3000`, and a request to the
  LAN IP is refused.
- **Fixed, open relay and wide dev signer.** `/api/setup/submit` relayed any
  signed testnet transaction. The dev signer signed any transaction whose
  source was its own key, with any operations. Both now accept only
  transactions this server prepared in the last 30 minutes. The match is on
  source, sequence and the exact operations including Soroban auth; the fee is
  not part of it, so a wallet may raise the fee. At most 500 entries are kept.
- **Fixed, plan from the browser.** `parsePlan` checked the USDC reserve only
  against Blend's limits. It now also requires the fixed testnet base
  (`USDC_RESERVE_BASE`, D2's `l_factor = 1`), so only `util` and `max_util`
  can change, as on screen 2.
- **Fixed, smaller.**
  - Bodies over 2 MB are refused from `Content-Length` before they are read.
  - `status` refuses a reserve list longer than 64.
  - `min_collateral` with fewer than 2 oracle decimals is an error instead of
    a `RangeError` (500).
- **Added headers.**
  - Content-Security-Policy: `'self'` only, `frame-ancestors 'none'`;
    `unsafe-eval` and the HMR socket in dev only.
  - `Cross-Origin-Opener-Policy: same-origin`.
- **Tests.** `test/setup-chain.test.ts` runs against a fake chain. It covers
  `prepare`, the relay, the dev signer, both services (their checks, the order
  of calls, the "off" switch), `status`, friendbot, and the route gates (CSRF
  variants, a rebinding host, an oversize body). Removing the fixes makes 4
  tests fail. Web: 35 tests.
- **Rerun.** The demo flow was run again on `127.0.0.1` with the CSP on.
  Screens 1–3 give the same values. Screen 4 finished all 10 steps, creating
  pool `CBVYPLPLJQNJ7GCBKXZ2366SJ4SFLEDIGSXRCGOLSBW7JAF5X5QES6QN`. Reading it
  back gives status 0, oracle = adapter, RWA authorized, threshold met,
  RWA `l_factor` 0. The console shows no CSP errors.
- **Not changed.** These were reviewed against CLAUDE.md; the gaps are stated
  in §19.5.
  - Testnet only: mainnet is read only.
  - Nothing is deployed without the checkbox and a signature for each step.
  - The two service steps run without a separate signature. They are opt-in,
    local and same-origin only.

### 19.7 Freighter end to end (2026-12-04)

**Protocol.** freighter-api 6.0.1 (`build/index.min.js`) talks to the extension
only through `window.postMessage`.

- The request is `{ source: 'FREIGHTER_EXTERNAL_MSG_REQUEST', messageId, type, ... }`.
- The response is `{ source: 'FREIGHTER_EXTERNAL_MSG_RESPONSE', messagedId, ... }`.
  The library spells the response field `messagedId`, and it must come from
  the same window.
- `REQUEST_CONNECTION_STATUS` and `REQUEST_PUBLIC_KEY` time out after 2 s with
  "not connected". The other requests wait without a timeout.

| Type | Request fields | Response |
| --- | --- | --- |
| `REQUEST_CONNECTION_STATUS` | | `{ isConnected }` |
| `REQUEST_ACCESS` | | `{ publicKey, apiError? }` |
| `REQUEST_NETWORK_DETAILS` | | `{ networkDetails: { network, networkUrl, networkPassphrase, sorobanRpcUrl } }` |
| `SUBMIT_TRANSACTION` | `transactionXdr, networkPassphrase, accountToSign` | `{ signedTransaction, signerAddress, apiError? }` |

**Test.** `apps/web/e2e/freighter.e2e.ts` (Playwright with the installed
Chrome) replaces only the extension, with a fake that answers this protocol
and signs in Node with a fresh testnet key. It drives the real UI through
screens 1–4. It checks:

- not installed;
- wrong network;
- the approval gate;
- a rejected signature, then a resumed setup;
- all 10 steps with 7 signatures;
- that every signing request names testnet and the connected account;
- an independent chain read: `get_admin` = the Freighter account, oracle = adapter, status 0.

**Run of 2026-12-04.** Wallet `GAMXIF54UXW5X3EKZ6YHXOE7PC6PGPE7BYLVUZWYQPW7BXVTLSIFHRYP`,
pool `CBT2X6CX7AS6RAOJEM3DS2QOJB5DQJVQBSZOJQ2MYZ2H2W3ZDUASG2JZ`, 70 s.

- A second run failed with `ERR_NETWORK_IO_SUSPENDED`: the machine's network
  was suspended. The app marked the step as failed with "Failed to fetch", and
  "Continue setup" can resume it.
- The test now stops at the first unexpected step error instead of waiting for
  its timeout.
- After that fix the rerun passed with no console errors: wallet
  `GBH22QCTBKK47WZY7SYKYG7GPYEO6DDX552PMAAJMLBTZP7I7LLR56FA`, pool
  `CCEKLRERLXD5B5Z66YECEBBDME5P3GTJUUHNU4GBEPPYXW6EPS2W227N`, 74 s. The
  earlier 404 was the missing favicon; `app/icon.svg` was added.

**Not covered.** The extension's own UI: unlock, the access prompt, and the
signing window, including whether it shows the right account and network. A
manual check is listed in `apps/web/README.md`.

**Installed extension (Opera GX, 2026-12-04).** The Chrome Web Store item
`bcacfldlkkdogcmkkibnjlakofdplcbk` installs as **"Varial Wallet" 5.53.1**.

- **Name:** "Varial Wallet", not "Freighter".
- **Description:** "non-custodial Stellar wallet".
- **Content script:** runs on `<all_urls>` at `document_start`.
- **Protocol:** the same as freighter-api's.
  - Message sources: `FREIGHTER_EXTERNAL_MSG_REQUEST` and
    `FREIGHTER_EXTERNAL_MSG_RESPONSE`.
  - Response field: `messagedId`.
  - Message types include `REQUEST_CONNECTION_STATUS` and `SUBMIT_TRANSACTION`.
- **References:** 39 to stellar.org, none to freighter.app.

The same store ID and the same protocol point to Freighter under a new name.
The app's `@stellar/freighter-api` 6.0.1 calls therefore apply to it unchanged.

**Manual run with the real extension (2026-12-04, Opera GX + Varial 5.53.1 on
Test Net).** The user ran screens 1–4 and approved each signature in the
extension. Wallet: `GBZHMOKW4DLX5IU663POXKPO2GN4PEJSPKGNXACSCRI7AJ3FH3C7I6YE`.
Pool: `CBGF5XB2LLRPWD7LHDUSD7ZEMCZKABZSKBCCZWT2PLLH24BDBMZL7WIG`.

`apps/web/e2e/verify-pool.ts <pool> <admin>` reads the pool directly from
testnet, not through the app. All 8 checks pass:

- `is_pool`
- `get_admin` = the wallet
- oracle = adapter
- status 0
- reserves USDC + RWA
- RWA `l_factor` 0
- RWA authorized
- backstop ≥ 50,001 LP

RWA `c_factor` 0.81, supply cap 250,000. The Freighter path, including the
extension's own windows, is now exercised end to end.

### 19.8 Audit of the Freighter work (2026-12-04)

This audit covers `components/wallet.ts`, the deploy step runner,
`e2e/freighter.e2e.ts` and `e2e/verify-pool.ts`. The adapter contract is
unchanged since Phase 5. No security finding: the relay and the dev signer
still accept only transactions this server prepared (§19.6).

**Fixed: the signer is not checked.** `signTransaction` returns
`signerAddress`, and the app ignored it. If the user switches accounts in the
extension after connecting, the transaction is signed by the wrong key. It then
fails on chain with an error that does not say why. Now the app refuses such a
signature, names both accounts, and nothing is relayed. An empty signed XDR is
also refused.

**Fixed: deploy's return value is trusted.** The pool address was stored
without a check. Now it must be a contract address; otherwise the step fails
with the transaction hash.

**Fixed in the e2e test.**

- The fake extension could throw inside its binding. The page then got no
  answer, and the test waited out its 6-minute timeout. Now the fake always
  answers, collects violations, and the test asserts there are none.
- Two new cases:
  - The extension switched to mainnet mid-setup: "Network mismatch", nothing
    signed.
  - Another account signs: the account is named, nothing is submitted.

**Fixed in `verify-pool.ts`.**

- It stops with a clear error if the adapter id or the Phase 4 addresses are
  missing, instead of reporting a confusing FAIL.
- It checks that the arguments are well-formed addresses.
- It also checks the USDC reserve's fixed base (`c_factor` 0.95, `l_factor` 1).

**Runs.**

- **e2e:** passed in 82 s; pool
  `CC4MC6K4KYOIUQXLXFJTLB3L4CYA746WVKRH3M3HZCTWEUST5TYLZWP4`.
- **Mutation:** with the signer check removed, the e2e fails at the
  account-switch case. The chain's rejection replaces the named error.
- **`verify-pool.ts` on the user's Varial pool:** 9/9 ok. With the wrong admin
  it reports FAIL and exits 1.

**Note on data.** §19.7 records the user's testnet wallet address. It is a
public testnet account with no real funds. Remove it before publishing the
repository if it should not be linked to you.

---

## 20. Audit fixes (2026-12-05)

A five-part review (contract, risk model, analyzer, simulator, web/ops) found
gaps; this section records what changed and the sources behind it.

### 20.1 Adapter governance (D10)

Constructor: `__constructor(admin, guardian, source_oracle)`.

| Function | Who | Effect |
| --- | --- | --- |
| `set_asset_config(asset, config)` | admin | First config of a **new** asset only (`AssetAlreadyConfigured` #6 otherwise) |
| `queue_asset_config` / `apply_asset_config` / `cancel_asset_config(caller, asset)` | admin / anyone after ETA / admin or guardian | 7-day change of a configured asset |
| `set_ref_price(asset, ref)` | ref updater (D13, §22) | ≤ `max_ref_step_bps` of the current ref (`RefStepTooLarge` #9), once per `min_ref_interval_secs` (`RefStepTooSoon` #10) |
| `pause(caller, asset)` / `unpause(asset)` | admin or guardian / admin | Paused: `lastprice`, `price`, `prices` → `None`. **Removed in D15 (§24.2).** |
| `queue_source_oracle` / `apply_source_oracle` / `cancel_source_oracle(caller)` | admin / anyone / admin or guardian | The new source must have the same `decimals()` (`InvalidSourceDecimals` #3) |
| `queue_guardian` / `apply_guardian` / `cancel_guardian` | admin / anyone / admin | |
| `set_admin` / `accept_admin` | admin / new admin | Two steps (D6) |
| `extend_ttl` | anyone | Instance + every asset's config, queued config and ref-step entries |

Errors: `NothingQueued` #7, `TimelockNotExpired` #8, `NotAuthorized` #11.
Events (snake_case of the struct, soroban-sdk-macros 30.0.0
`derive_event.rs:145`): `asset_config_set`, `asset_config_queued`,
`asset_config_cancelled`, `ref_price_set`, `asset_paused`, `asset_unpaused`,
`source_oracle_queued`, `source_oracle_set`, `source_oracle_cancelled`,
`guardian_queued`, `guardian_set`, `guardian_cancelled`, `admin_proposed`,
`admin_set`.

`AssetConfig` gained `low_band_bps: u32`, `window_secs: u64`,
`max_ref_step_bps: u32` (XDR map keys sorted: `cap_bps, hard_band_bps,
low_band_bps, max_age_secs, max_ref_step_bps, mode, ref_price, window_secs`).
`Fixed` requires every band, the window and `max_age_secs` to be 0;
`max_ref_step_bps` applies to both modes.

### 20.2 The confirmation window (D11)

`lastprice` (Guarded), in order:

1. Source `try_lastprice`; error or `None` → `None`.
2. Stale (`now − ts > max_age_secs`) or from the future → `None`.
3. `price ≤ 0` → `None`. In band → clamp to the cap, done.
4. Out of band and `window_secs > 0`: source `try_prices(asset, 12)`
   (`MAX_WINDOW_RECORDS`); the newest record with `now − ts ≤ window_secs` and
   in band, clamped to the cap.
5. None found: below the band → the latest price unchanged; above → `None`.

**Effective window.** Only 12 records are read. With Reflector Pulse's 300 s
resolution they reach back `11 × 300 s + age of the latest record`, i.e.
55–60 min. A window longer than that changes nothing; the risk engine
recommends `min(windowSecs, 12 × resolution, 86,399)` = 3,600 s for USTRY.
A downward push must therefore hold for every record in the window (≈ 12×
the cost of one record), and a breaker push must hold above the band for as
long before it can halt the pool.

**Mock oracle.** `contracts/mock-oracle` keeps a history and answers
`prices(asset, n)` newest first, as Reflector does.

### 20.3 Risk engine (risk report 1.1.0)

- **NAV gate.** Asset classes that need a NAV (`tokenized_treasury`, …) get
  `NEEDS_INPUT` (`REFERENCE_NAV_REQUIRED`) without `--reference-nav`: taking
  ref from the oracle or market would carry a manipulated price into the
  adapter. Oracle vs NAV: warning above 3 %, `NEEDS_INPUT` above 20 %
  (`NAV_ORACLE_DEVIATION`).
- **Jump risk.** If the issuer can freeze or claw back, `--backstop-usd` is
  required; `supply_cap ≤ backstop × backstopMultiple / (p_cap × c_factor)`,
  so a permanent freeze of B_max is covered. Binding `jump_risk`.
- **Adapter recommendations.** `low_band_bps = 3 × (interval move + half
  spread)` in [1,000, 5,000]; `window_secs` as above; `max_ref_step_bps =
  interval move + NAV drift` in [25, 1,000]. USDC (Fixed): all 0.
- **AMM fee.** Push-up cost divides the gross by `1 − fee`; push-down divides
  the tokens sold by `1 − fee`.
- **Oracle kind.** Cards carry `priceSource.kind` (`dex`, `aggregated`, `admin`,
  `unknown`; `--oracle-kind` declares it). The red line "no trusted price
  source and no reference NAV" clears with a NAV, or with an `aggregated` /
  `admin` quote; a `dex` or `unknown` quote alone needs the NAV (a DEX-fed
  source cannot also be the reference: YieldBlox).

USTRY (NAV 1.08, backstop $62,500): c_factor 0.83, supply cap 68,000
(binding `jump_risk`; liquidity 558,023, pool size 984,329), B_max
$62,174.30, cap 200 bps, band 2,000, low band 1,000, window 3,600 s, max age
900 s, ref step 150 bps.

### 20.4 Analyzer (risk card 1.3.0)

- **Issuer control.** `issuer.control.keysForLow/Medium/High`: the fewest
  signers that reach each threshold (`null` = impossible). stellar-core
  `56c259d2` thresholds: AllowTrust and SetTrustLineFlags are LOW
  (`TrustFlagsOpFrameBase`), Payment and Clawback MEDIUM (the default),
  SetOptions changing signers, weights or thresholds HIGH. Findings
  `ISSUER_SINGLE_KEY`, `ISSUER_LOCKED`.
- **SEP-1** (stellar-protocol `ecosystem/sep-0001.md` @ `f00668e4`):
  `https://<home_domain>/.well-known/stellar.toml`, ≤ 100 KB, `[[CURRENCIES]]`
  with `code` + `issuer`, `ACCOUNTS`, `DOCUMENTATION.ORG_NAME`. The fetch
  refuses IPs, ports, `localhost` and private suffixes, and redirects (SSRF).
  Statuses `ok`, `not_listed`, `no_home_domain`, `fetch_failed`, `invalid`,
  `skipped`. Findings `SEP1_NO_ATTESTATION`, `SEP1_ISSUER_NOT_IN_ACCOUNTS`,
  `SEP1_UNVERIFIED`, `SEP8_REGULATED`.
- **Holders.** Horizon `/accounts?asset=CODE:ISSUER` lists trustline holders
  ordered by **account id**, not balance, so the top holders need a full scan
  (capped at 2,000 accounts, `complete: false` beyond). Balances are matched
  on code **and** issuer. `supply.totalOutstanding` = trustlines + pools +
  contracts + claimable balances; `contractShare`; `concentration`
  (`HOLDER_CONCENTRATION` above 50 % for one holder). Supply in contracts above
  5 %: `SUPPLY_IN_CONTRACTS`.
- **Soroswap** (soroswap/core `6eade008`): factory `get_pair(a, b) ->
  Address`, pair `token_0()`, `get_reserves() -> (i128, i128)`, 0.3 % fee on
  the input. Factories: mainnet
  `CA4HEQTL2WPEUYKYKCDOHCDNIV4QHNJ7EL4J4NQ6VADP7SYHVRYZ7AW2`, testnet
  `CDP3HMUH6SMS3S7NPGNDJLULCOXXEPSHY4JKUKMBNQMATHDHWXRRJTBY`. Soroban AMMs are
  not on Horizon (§14.1), so custom tokens are now measured through Soroswap.
- **HTTP.** 15 s timeout, 2 retries on 429/5xx/network errors with backoff and
  `Retry-After`; RPC 20 s.

USTRY live (2026-12-05): Soroswap USTRY/USDC ≈ $93k TVL, largest holder
85.5 %, 9.5 % of supply in contracts, SEP-1 `ok` (Etherfuse, reserves
attested), 3 keys at every threshold.

### 20.5 Blend auctions (pool @ `0bf9b74`)

- `auction.rs:212-226`: for the first 200 ledgers the lot grows 0.5 % per
  ledger (bid fixed); from ledger 200 the bid falls 0.5 % per ledger, reaching
  0 at ledger 400.
- `user_liquidation_auction.rs`: liquidation incentive `1 + (1 − c_factor)/2`;
  a partial liquidation must leave HF in [1.03, 1.15]; a full liquidation
  (percent > 95) is allowed only if 95 % would take all collateral or leave
  HF ≤ 1.15.

The simulator's `auction` scenario uses these; its other scenarios keep the
simpler seize-all model (§18.2), and the two agree on who is liquidated.

### 20.6 Simulator (simulation report 1.1.0; today 1.6.0, 20 scenarios, §25.3)

14 scenarios (simulation report 1.3.0; the list is `src/scenario-list.ts`,
which the web page counts): the 5 of §18 and YieldBlox, plus `breaker-attack`,
`downward-push`, `nav-move`, `nav-drift` (D13), `interest-accrual`, `auction`, `cascade`,
`backstop-stress`. Variants `-aegis-window` (D11) and `-aegis-d1` (window 0)
show what the window buys. USTRY example (`examples/simulation-report.json`):

- Breaker attack (source pumped 2× above an 8 % drop): window 2 liquidated,
  like the honest baseline; D1 and no adapter 0.
- Downward push −25 % for 1 record: window 0 liquidated, D1 15; held for 12
  records, all 15.
- Cascade after −8 %: half the positions liquidated at 3,600 s with the window,
  300 s without.
- Backstop vs BLND: B_max fully covered at today's BLND price; 57.7 % at −50 %,
  27.7 % at −80 % (the Comet LP is 80 % BLND, value ∝ price^0.8).

### 20.7 Web app and scripts

- Every API route checks the Host header (loopback names, or
  `AEGIS_WEB_ALLOWED_HOSTS`): another Host is DNS rebinding → 421.
- Screen 2 takes the issuer NAV and backstop; the D11 fields are editable and
  re-validated like the contract does.
- Deploy progress is stored per wallet **and plan hash** (sha256 of the
  canonical plan). The factory salt is `sha256("aegisfi-web-pool|" + wallet +
  "|" + plan hash)`, so a retried deploy cannot create a second pool, and
  `POST /api/setup/recover` finds a pool whose answer was lost: the wallet's
  Horizon operations (`invoke_host_function` with `parameters`: contract,
  function, args as base64 ScVal), the `deploy` call with this salt, its return
  value from RPC `getTransaction` (RPC history window), checked with the
  factory's `is_pool`.
- `deploy-oracles.ts` creates a guardian key (`GUARDIAN_SECRET`) and passes it
  to the constructor; `setup-pool.ts` calls `set_asset_config` only for an
  asset the adapter does not know, and stops with a clear message if a known
  asset's config differs (it can only change through the 7-day queue).
- CI: `.github/workflows/ci.yml` (fmt, clippy `-D warnings`, cargo test, wasm
  build and hashes; pnpm build, typecheck, test).

### 20.8 Wasm and testnet (2026-12-05, protocol 30)

Wasm (`stellar contract build`, Rust 1.100.1): `aegis_adapter.wasm`
`f69338fc137b725594d70e5c58b66ed24dab250ecc7b7f4e189f1bd63eee984e` (27,885 B),
`mock_oracle.wasm` `c6f15d9d6300ee295a0981b37264ce825cbf74e283c39ae62f0addbc2ed6a3e1`
(7,202 B, unchanged, reused).

| What | Address |
| --- | --- |
| mock-oracle (reused) | `CDTOB35WAXPPXETTHZ7MCFAHYP6677H7ABZL3TZHWUJ3G6R2N7JW3BZY` |
| aegis-adapter | `CBY36UAR6I4ZMNN76KLMLGRQ7LOACDZA2C6TB4EVGQTORJ7KTPPPYOAH` |
| guardian | `GBXB5ODYGC5Y25UAJASI6HP7DBFQMVTGAUAPSKVUXDQSNSOTRXTRBE6Y` |
| adapter + pool admin | 2-of-3 multisig `GCL2ZX4IDJ4OTZOD6R63MM4QAJXOU2EE6DCMHLZNXM5Q2AH2AK7WPGAY` |
| AEGRWA SAC | `CCGVYV5B3IB7QX73T2FUWVGB2XUA32C2PDIKIE2IHSHG6TQN5TJF33WO` |
| BLND / USDC SAC | `CACX5OZ4VDLFVTXQUHF6YTJBU2BYDIULUDG45QJFJD4XSPTBP4LFA3XP` / `CB7LSXPDAUPX735OLJ2YBBXRM7Q64NWEZJA6BEZWFBWJC5EGJ6YUUL4Z` |
| comet LP / factory | `CDXKJJ6LG5V42SP3BSGINZUZI5Q33P63D35FX5LFXIX3C2S2CNM2Z4LO` / `CAGPCI5HGNK4HQBP2DZ7JTFTFDIDQBHMRTEZEKSH25HNC6GY7ERAZT45` |
| emitter | `CB4SYAXUASX2WDYJWAOG6WNL34MKZMGR2GXSUDW26VBRINVNJZ3QBJ4B` |
| pool factory | `CDFA54K6DT6UDZKB7CYYQZSG5VVUEBBCPIBXMOCXVR4IXLUIJ6S3U6DY` |
| backstop | `CCDLP6GL7XV2R52N2LU2J2XCS756E6AYD3VJVJ7WONICZCQLP2VAWSNM` |
| pool (setup-pool.ts) | `CDMMMO7ZLWK34VTE67DRUK4ORQOPISYITHM47QTKBTPMTSLM7JU5YKFP` |
| pool (web, test signer) | `CDCZXXUHIZVS3TE33VVJ6VDKWYEUV5B6WKFTK57Z2A6CIIX65URNJGUH` |

`setup-pool.ts --fresh`: 10/10 steps in 155 s. Adapter configs signed 2-of-3
(AEGRWA Guarded with low band 1,000, window 3,600 s, ref step 150; USDC
Fixed); reserves c_factor 0.83, supply cap 68,000, l_factor 0; backstop 50,001
LP over the threshold; demo borrow 5,000 USDC against 10,000 AEGRWA, HF
1.7928; B_max = 68,000 × 1.1016 × 0.83 = 62,174.304 USDC; pool admin handed
to the multisig.

Web (screen 4, test signer): 10 steps, all six on-chain checks pass. Then,
live: `POST /api/setup/recover` found the pool from the deploy tx
`a1ccb6f3…4d78`; preparing `deploy` again for the same wallet and plan fails
in simulation with the "already deployed, use Find my pool" message; a request
with `Host: rebind.evil.example:3000` gets 421, `127.0.0.1` gets 200.

Tests: cargo 74 (adapter 59, mock 15), fmt and clippy `-D warnings` clean;
TypeScript 317 (analyzer 104, risk engine 44, testnet scripts 29, simulator
101, web 39); `next build` passes.

## 21. Remaining gaps (2026-12-05)

### 21.1 Aquarius AMM (risk card 1.4.0)

Source: AquariusDeFi/aquarius-sdk `c509e8b4` (`javascript/src/networks.ts`),
checked against live mainnet and testnet calls (the older
`AquaToken/soroban-amm` repo is gone).

- Routers: mainnet `CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK`,
  testnet `CBCFTQSPDBAIZ6R6PJQKSQWKNKWH2QIV3I4J72SHWBIK3ADRRAM5A6GD`
  (env overrides `AQUARIUS_ROUTER_MAINNET`, `AQUARIUS_ROUTER`).
- Router `get_pools(tokens: Vec<Address>) -> Map<BytesN<32>, Address>`. The
  tokens must be sorted by their **contract id bytes** (`sortContractIds`),
  otherwise the call fails. One pair can have several pools (fee tiers, types).
- Pool views: `pool_type() -> Symbol` (`constant_product`, `stable`,
  `concentrated`), `get_fee_fraction() -> u32` (basis points; 10, 30, 100
  seen), `get_tokens() -> Vec<Address>`, `get_reserves() -> Vec<u128>` in
  `get_tokens` order.
- The fee is taken from the input: the pool's `estimate_swap` matched
  `y·a·(1−f) / (x + a·(1−f))` exactly, the same model as classic and Soroswap
  pools.
- Only `constant_product` pools are priced (`aquarius:<pool>` in
  `markets.amm.pools`, `protocol: 'aquarius'`). Stable and concentrated pools
  are listed in the limitations as not modelled. A read error becomes the info
  finding `AQUARIUS_READ_FAILED`; the card is still produced.
- Like Soroswap, Aquarius pools are read at their current reserves; there is no
  history in Horizon (§14.1).

USTRY live (2026-12-05): Aquarius USTRY/USDC
`CCX2TYR4AQTPPMTZOIMP3YIBHAYLLSTXVP47PAGTL753PCQFSKV32MIA` (constant product,
≈ 1.02M USTRY / 1.10M USDC, ≈ $2.19M TVL) is the deepest AMM venue. SDEX bid
depth within 5 % fell to ≈ $272k (≈ $547k the day before). The risk engine's
cheapest-venue rule is unchanged: the manipulation cost lower bound is still
set by the thinnest venue, so a deep pool does not raise it.

### 21.2 Volatility from thin data (card 1.4.0, risk config 1.2.0, report 1.2.0)

The analyzer's 7-day hourly series gave only a point σ. It now also returns:

- `dailyStdDevUpperPct`: one-sided 95 % upper bound from the chi-square
  distribution, σ_up = σ·√(n / χ²₀.₀₅(n)) (Wilson–Hilferty quantile).
- `excessKurtosis` of the per-hour-normalised returns (`null` below 8 returns).
- `tradedHourShare`: the share of hours with at least one trade.

The risk engine (`config/risk-config.json` → `volatility`):

- `useUpperBound` (true): h_vol and the stress drop use σ_up.
- `fatTails` (true), `minStudentDf` (4.5): a Student-t matched to the
  kurtosis, ν = max(minDf, 4 + 6/k), scaled to unit variance; its quantile at
  the normal z's tail probability replaces z, never below the normal z
  (`src/tails.ts`).
- `sparseTradedHourShare` (0.5): below it the warning `VOLATILITY_SPARSE_DATA`.
- The cap, low band and ref step keep the point σ and the normal z on purpose:
  a wider cap would raise `B_max`.

USTRY: σ 0.572 %/day, σ_up 0.630 %, kurtosis 26.1 (ν = 4.5, z 2.628 instead of
2.326), traded-hour share 0.976. h_vol rose to 1.66 %; c_factor stays 0.83
(bound by the cap rule, not by the haircuts), supply cap 68,000 and B_max
$62,174 are unchanged.

### 21.3 One-shot status check

`pnpm status` (`scripts/testnet/src/status.ts`, pure rules in
`status-checks.ts`, report schema `aegisfi.status-report` 1.0.0) reads the
adapter, its source and the pool once and prints findings with a verdict
(`ok` / `warning` / `alert`; exit codes 0 ok or warning, 1 alert, 2 error).
It is a manual check; `pnpm monitor` (§21.8) polls it continuously.

- Reads: adapter views by simulation; TTLs with `getLedgerEntries` for the
  instance, the code and each persistent `Config(asset)` entry; Blend
  `get_config`, `get_reserve_list`, `get_reserve` (b_rate and d_rate have **12
  decimals**; total supply = ⌊b_supply·b_rate / 1e12⌋) and the backstop's
  `pool_data`.
- Findings and the procedure for each: `GOVERNANCE.md` §4.

First live run on the testnet pool returned ALERT: the mock price was
42,395 s old against `max_age_secs` 900, so the adapter returned `None` and
Blend would reject every price read (`SOURCE_STALE`, `ADAPTER_PRICE_NONE`).
One `set_price` (tx `aa45751f…`) fixed it; the next run was OK (Blend sees
1.08, B_max 62,174.30). The mock has no keeper: a demo needs a fresh price
first (`docs/PILOT.md` §9).

### 21.4 CI

soroban-sdk 30's build script stops a plain `cargo build --target
wasm32v1-none` of a contract ("requires stellar-cli v30.0.0+"). CI now
installs stellar-cli 30.0.1 from the pinned GitHub release asset (sha256
`48c70074…658f`) and runs `stellar contract build`. Wasm hashes are printed to
the step summary, not asserted.

Local equivalent (2026-12-05): fmt and clippy clean, cargo 74 (adapter 59,
mock 15); TypeScript 335 (analyzer 111, risk engine 48, testnet scripts 36,
simulator 101, web 39); typecheck clean, `next build` passes. Local wasm
hashes match the deployed ones (§20.8).

### 21.5 Freighter end to end, web

`node apps/web/e2e/freighter.e2e.ts` against the dev server (2026-12-05): exit
0 in 76 s. Covered: not installed, a mainnet wallet refused, a rejected
signature, a network switch mid-flow refused with nothing signed, a signature
from another account named and not submitted, then all 10 steps with 7
signatures. Pool `CATUUS7ZOXBRNFDWGWEFMSWICGWKVWHWNE3E6EZLCIQCIQJLQ3R4F3HK`:
admin = the Freighter account, oracle = adapter, status 0.

Screen 1 now shows the volatility upper bound, kurtosis and the share of hours
traded under the volatility tile, plus the five largest AMM pools with their
protocol (classic, Soroswap, Aquarius).

### 21.6 Pool scan of existing Blend pools (`scan-pool`, config 1.3.0)

The review's "public pool safety score" item. `pnpm scan-pool --network
mainnet --pool YieldBloxV2 --pool FixedV2` (risk-engine `src/scan-cli.ts`,
scoring in `src/pool-scan.ts`, reader in analyzer `src/blend.ts`, report schema
`aegisfi.pool-scan` 1.0.0). Read-only; exit 1 for grade D or F.

Interfaces (blend-contracts-v2 `0bf9b74`, all checked live on mainnet):

- Pool `get_config`, `get_reserve_list`, `get_reserve(asset)`; b_rate and
  d_rate have 12 decimals (§21.3).
- The pool's backstop has **no getter**: it is the instance storage key
  `Backstop` (`pool/src/storage.rs` `BACKSTOP_KEY`), read from the ledger entry.
- Backstop `pool_data(pool) -> PoolBackstopData { tokens, shares, q4w_pct,
  blnd, usdc, token_spot_price }` (`backstop/src/backstop/pool.rs`):
  `token_spot_price` = 5 × USDC per LP token (7 decimals); value = tokens × spot.
- Backstop `reward_zone() -> Vec<Address>`. It was empty on 2026-12-05, so
  pools are named from blend-utils `mainnet.contracts.json`
  (`YieldBloxV2` `CCCCIQSD…GYFS`, `FixedV2` `CAJJZSGM…YBXBD`).
- A failed simulation (`SimulationError`) is a finding (e.g. `PRICE_MISSING`);
  a transport error (timeout, RPC 429) stops the scan. The first live run had
  shown rate-limit errors as missing prices; reads are now sequential with
  longer backoff on 429.

Scoring, per collateral reserve (c_factor > 0, enabled):

- Borrowable from the other reserves: `supply × max_util − liabilities`
  (Blend checks max_util on the borrowed reserve), highest l_factor first,
  each USD of B using 1/l_B of power.
- For each multiple k in `poolScan.pumpMultiples`: tokens needed =
  power to drain / (k × p × c), limited by the supply-cap room; profit =
  borrowed − tokens × p − the net cost of pushing the cheapest venue to
  k × fair (analyzer card, `buildVenues`). Venues are costed only if the
  oracle can follow them (kind not `aggregated`); with kind `unknown` the
  finding says which venue the oracle would have to follow.
- `withAdapter`: what the current supply cap allows at ref × (1 +
  `adapter.minCapBps`), the B_max bound an adapter would give.
- Findings: `PRICE_MISSING`, `PRICE_STALE` (> 24 h, Blend rejects),
  `PRICE_AGING`, `PROFITABLE_PUMP`, `CHEAP_PUMP` (cost < k × gain),
  `EXPOSURE_UNMEASURED`, `DEEP_MARKET_NOT_COSTED` (XLM, USDC: config
  `deepMarketAssets`), `SUPPLY_CAP_DOES_NOT_BIND` / `ADAPTER_BOUND`,
  `DEX_FED_ORACLE`, `ORACLE_MARKET_DEVIATION`, `TOKEN_RED_LINES`,
  `BACKSTOP_EMPTY` / `_THIN` / `_QUEUED` / `_UNKNOWN`, `POOL_NOT_ACTIVE`
  (pump findings drop to warning while borrowing is off),
  `ORACLE_DECIMALS_FAILED`, `RESERVE_DISABLED`, `NOTHING_TO_BORROW`.
- Grade: F critical, D high, C warning, B info only, A nothing.

Live result (2026-12-05, `packages/risk-engine/examples/blend-mainnet-scan.json`):

| Pool | Status | Supplied / borrowed | Backstop | Grade |
| --- | --- | --- | --- | --- |
| YieldBloxV2 | 3 (on ice) | $116.6k / $40.4k | $0 (42.4 % queued) | D |
| FixedV2 | 3 (on ice) | $113.1M / $15.3M | $0 (8.3 % queued) | D |

- **USTRY's c_factor in YieldBloxV2 is now 0** (no longer collateral). The
  collateral reserves are XLM, USDC and PYUSD.
- **Both pools report to backstop `CAQQR5SW…G3IM7`, whose LP token is worth
  $0.** The comet LP `CAS3FL6T…GRVEAM` holds 0.38 USDC and 442 BLND against a
  total supply of 1.86 × 10²⁷ raw units; the backstop's own `token_spot_price`
  is 0. Checked three ways: `pool_data`, the comet's `get_balance`, and the SAC
  balances of the comet.
- Every collateral supply cap is far above what draining the pool needs
  (e.g. FixedV2 EURC 10⁹), so even a price cap would not bound the loss.
- PYUSD (YieldBloxV2) and EURC (FixedV2) have thin Soroban AMM pools that cost
  $3 and ≈ $3k to push 100×. The pump would pay from 1.5× **if** the pools'
  oracles followed those venues. The oracles (`CD74A3C5…`, base USDC;
  `CCVTVW2C…`, base `Other:USD`) were not in the known list, so their kind was
  `unknown`. **Resolved 2026-12-12 (read from mainnet RPC, `oracles` /
  `asset_configs` / `base` / `assets`):** both are blend-capital
  `oracle-aggregator` contracts (functions `oracles`, `asset_configs`,
  `max_age` = 900, `lastprice`; no `resolution`). `CD74A3C5…` wraps the Reflector
  Stellar DEX feed `CALI2BYU…` (base USDC SAC): kind `dex`. `CCVTVW2C…` wraps the
  Reflector external feed `CAFJZQWS…` (base `Other(USD)`, symbols such as XLM,
  USDC, EURC; not Stellar DEX trades): kind `aggregated`. Both are recorded in
  `config/pool-table.json`. Effect on the table: FixedV2 F → D (the 1.5× EURC
  pump finding is gone), YieldBloxV2 stays F (DEX-fed, empty backstop).
  **Automatic detection (2026-12-12):** `detectOracleKind`
  (`packages/analyzer/src/oracle-kind.ts`) reads this itself when no
  `--oracle-kind` is given: `oracles()` on an aggregator (up to two levels),
  then each feed's `resolution`, `base` and `assets`. A Reflector feed with a
  `Stellar` base and assets is `dex`; one with an `Other` base and assets is
  `aggregated`. A mix of kinds, an unrecognised feed, an empty aggregator or a
  call that fails inside the contract gives no answer and the worst-case
  assumption stays; a transport error is thrown, never read as "unknown". An
  explicit `--oracle-kind` or pool-table `oracleKind` wins over detection.

Web: a second tab, "Scan an existing Blend pool" (`components/ScanScreen.tsx`).
`GET /api/scan-pool` lists the named pools (`?example=1` returns the committed
scan); `POST /api/scan-pool { network, pool, oracleKind, markets }` runs
`runPoolScan` (risk-engine `src/scan-run.ts`, shared with the CLI). The pool
must be a contract address or an own-property name of `BLEND_MAINNET.pools`;
the same Host, CSRF and JSON checks as every route apply. Checked in the
browser: offline scan and a live YieldBloxV2 scan (markets off, ≈ 20 s), no
console errors.

Not done from the same review list: reading `ref_price` from a signed NAV
feed. It needs a contract change and a second price input, which is close to
the out-of-scope "multi-source price"; `ref_price` stays admin-set with the
daily step limit (D10).

### 21.7 Downward bound (D12, risk report 1.3.0)

`packages/risk-engine/src/downward.ts`, wired into `recommend.ts`.

- **Protected borrowers.** A push down to `ref × (1 − low_band)` passes at
  once (D1). Below it the adapter returns the newest in-band record until the
  drop has lasted the window (D11), and an attacker can first post a record
  just inside the band. So borrowers with HF < 1 / (1 − low_band) are not
  protected, and those above it can only be liquidated by a push held for the
  window. `downwardRule.safeHealthFactor` is that threshold.
- **Gain.** For a borrower with HF h₀ at the fair price and an oracle at
  `ref × (1 − d)`, the loss is the lot valued at ref minus the repaid debt,
  with Blend's sizing as the simulator models it (incentive 1 + (1 − c) / 2,
  partial liquidation to HF ∈ [1.03, 1.15], full if 95 % empties the
  collateral). The engine takes the largest loss over 24 HF samples in
  `[1 / (1 − low_band), 1 / (1 − d))` and assumes all `supply_cap` tokens sit
  in such positions. `test/downward-parity.test.ts` (simulator) checks the
  loss against `liquidationQuote` on 168 cases.
- **Cost.** The cheapest venue's net cost of **one** push to the depth (1 %
  grid to −95 %). Holding the push is assumed free (no arbitrage refill).
- **Rule.** cost ≥ k × gain at every depth. Output:
  `analysis.manipulation.downwardRule { safeHealthFactor, incentive, k, worst,
  supplyCapWhereRuleHolds, points[], ruleHolds }`.
- **Not enforced.** An enforced version (widen `low_band`, then cut
  `supply_cap`) was tried and dropped: USTRY's `supply_cap` fell to 0.22
  tokens, the synthetic test token's from 20,000 to 70. Selling into bids near
  the fair price costs little net, and an empty venue costs nothing. USTRY now
  shows `DOWNWARD_UNBOUNDED` (tightest at −11 %: $0 vs $7,693). The example
  report changed only in this finding and the new field; the recommended
  parameters are the same.
- **What would bound it.** A price input the attacker cannot move: a signed
  NAV feed (or admin/guardian confirmation) before the adapter passes a price
  below the lower band. That trades away D1: a real crash beyond the band
  would liquidate only after `ref_price` moves, at most `max_ref_step_bps`
  per day (D10). Not done; it is close to the out-of-scope multi-source price.
- **Web.** The parameters screen now lists the risk engine's warnings
  (`source: 'engine'`, e.g. `DOWNWARD_UNBOUNDED`, `CHEAP_VENUE`) under the
  verdict; before, the report reached the browser but they were not shown.
  Checked in the browser with the USTRY example card (NAV 1.08, backstop
  62,500), no console errors.

### 21.8 Continuous monitor (`pnpm monitor`)

Lifts "continuous monitoring" out of the out-of-scope list (2026-12-05).
`scripts/testnet/src/monitor.ts` (CLI) and `monitor-core.ts` (pure, tested in
`test/monitor-core.test.ts`).

- **Poll.** The `pnpm status` snapshot and `evaluateStatus`, then
  `getEvents` for the adapter from the ledger after the last poll (first run:
  the last 720 ledgers ≈ 1 h; out of retention: restart near the tip and emit
  `monitor_event_gap`). Pages of 100, following the cursor.
- **Events.** The adapter's `#[contractevent]` topics are the struct names in
  snake_case (`ref_price_set` in the test snapshots), the asset as the second
  topic, the other fields as a map. Checked live: the last day's events decode
  as `admin_proposed`, `admin_set` (handover to the multisig) and two
  `asset_config_set` (AEGRWA Guarded, USDC Fixed). Pool events are not read:
  their names are not verified here, and user actions would be noise; pool
  changes come from the snapshot diff instead.
- **State** (`deployments/monitor-state.local.json`, version 1, reset when the
  adapter or pool differs): open findings keyed by `code|subject`, `None` and
  deviation start times, read failures, last event ledger, the watched values.
  Written atomically (tmp + rename).
- **Notifications.** `opened` (new or escalated warning/alert), `reminder`
  (open alert, every 6 h), `resolved`, `change` (snapshot diff), `event`,
  `monitor` (`MONITOR_READ_FAILING` after 3 failures). Thresholds in
  `DEFAULT_MONITOR_THRESHOLDS`: `None` 15 min, deviation beyond `cap_bps` 1 h.
- **Delivery.** stdout, JSONL (`deployments/monitor.local.jsonl`, `--log
  none` to disable), webhook (`--webhook` / `AEGIS_MONITOR_WEBHOOK_URL`, https
  only; body `{ text, content }` so Slack and Discord both accept it; 10 s
  timeout, one retry; a failed post is logged, the poll still counts).
- **Live run (2026-12-05, ledger 6090174).** First poll: `SOURCE_STALE` and
  `ADAPTER_PRICE_NONE` for AEGRWA (mock price 4,480 s old: the mock has no
  keeper). Second poll and a 10 s loop for 35 s: no repeated notification.
- **Limits.** Testnet only (`testnetSettings`). A Blend reserve change is seen
  when applied, not while queued. The monitor cannot report its own death; run
  it under a process manager and watch that its log keeps growing. Ctrl+C or
  SIGTERM stops it after the current poll.

### 21.9 Demo metrics in the web app (simulation report 1.2.0)

- **Attack cost vs. gain** (parameters screen, "Attack cost vs. what it can
  take"): from the risk report at the recommended parameters. Three tiles:
  pushing to the cap with AegisFi (`manipulation.toCap`), the largest
  no-adapter push (`withoutAdapter`, 100×) and the tightest downward push
  (`downwardRule.worst`, D12). Each shows cost ÷ gain against the rule
  `cost ≥ k × gain`. USTRY: cap: no gain ($0 vs $0); 100× without the adapter:
  $21 to take $6.02 M; −11 %: $0 to take $7,693. Edits on that screen are not
  re-costed.
- **How long liquidations stop** (stress screen, breaker attack): new
  `breakerAttack.holdHours` (sim config, default 6) and `haltTimeline` in
  `packages/simulator/src/attacks.ts`. For every source record while the push
  is held it asks whether the oracle returns `None` or no borrower who is
  underwater at the market is liquidatable at the oracle price. New variant
  extras: `holdSecs`, `liquidationsStoppedSecs`, `liquidationsStoppedAfterSecs`.
  USTRY, 2× pump held 6 h: with the window (D11) liquidations go on for
  55 min (11 records), then stop for 5 h 5 min; without the window (D1) and
  without the adapter they stop at once for 6 h. Holding costs $0 per hour on
  USTRY's empty XLM pair.
- A pump that stays inside the band also stops them: it passes, and at the
  pumped price the few underwater borrowers look healthy. Only `cap_bps`
  bounds that (test `counts no stop without a push, but an in-band pump stops
  them at once`).
- Checked in the browser with the USTRY example card (NAV 1.08, backstop
  62,500), no console errors.


## 22. Reference price split from structural settings (D13, 2026-12-05)

### 22.1 Contract

- New role `ref_updater`: the only signer of `set_ref_price`. Stored under
  `DataKey::RefUpdater`; when none was ever applied, `ref_updater()` returns
  the current admin, so an admin transfer carries it.
- `queue_ref_updater(addr)` (admin, ETA = now + 7 days), `apply_ref_updater()`
  (anyone after ETA), `cancel_ref_updater(caller)` (admin or guardian), view
  `queued_ref_updater()`. Events `ref_updater_queued`, `ref_updater_set`,
  `ref_updater_cancelled`.
- `AssetConfig` gained `min_ref_interval_secs: u64` (XDR keys sorted: `cap_bps,
  hard_band_bps, low_band_bps, max_age_secs, max_ref_step_bps,
  min_ref_interval_secs, mode, ref_price, window_secs`). Validation:
  `min_ref_interval_secs >= MIN_REF_INTERVAL_SECS` (3,600) in both modes.
  `set_ref_price` rejects a step sooner than `last + min_ref_interval_secs`
  with `RefStepTooSoon` #10, a step larger than `max_ref_step_bps` with
  `RefStepTooLarge` #9. Both fields change only through `queue_asset_config`.
- Tests: a step within limits applies at once; too large and too soon are
  rejected; the interval is per asset; step size and interval change only
  after 7 days; the ref updater is replaced and cancelled through the queue.
- No upgrade function: the wasm stays immutable (an option, not a decision;
  see the summary to the user, 2026-12-05).
- The deployed testnet adapter is the old wasm; a redeploy needs new pools,
  since a Blend pool's oracle cannot be changed.

### 22.2 Off-chain

- Risk config 1.4.0: `adapter.minRefIntervalSecs` 3,600, `minRefStepBps` 50;
  `rwaReserve.util` 0.05, `maxUtil` 0.1. Risk report 1.4.0 recommends
  `min_ref_interval_secs` and the RWA reserve's `max_util` (inert while
  `l_factor = 0`, the second line if it is ever raised). `max_ref_step_bps`
  is sized so steps over one liquidation interval cover the stress move plus
  drift; the rationale states the worst-case daily walk.
- Simulation report 1.3.0, 14 scenarios. `nav-drift`: NAV +0.01 %/day for 30
  days, then −3 % in one day. Variants `-ref-steps` (ref follows in hourly
  steps), `-ref-locked` (ref unchanged) and `-raw`. Liquidations keep working
  throughout, since downward prices pass (D1).
- `packages/simulator/src/scenario-list.ts` is the list of scenario ids;
  `runAll` throws if it drifts, and the web page shows its length
  (`@aegisfi/simulator/scenario-list`, a Node-free subpath export).
- Web: the services section is titled "What's inside", as are its nav links; the pool grade carries
  "Automated estimate from on-chain data. Not investment advice." and a link
  to `/methodology`, which renders `docs/METHODOLOGY.md` at build time.

### 22.3 Testnet redeploy after D13 (2026-12-05)

`deploy-oracles.ts` (both wasm hashes had changed), `multisig-admin.ts`
(existing 2-of-3 account), then `setup-pool.ts --fresh`; `pnpm status` OK.
The earlier adapter and pool (§20.8) stay on chain with the old wasm.

| Contract | Address |
| --- | --- |
| mock-oracle (wasm `c8c3f164…b923a1`) | `CBYROHVWABLMB3TZYWQWVAL6GVILTWWFT6AEVFTQDQCOQEU23DE26RKI` |
| aegis-adapter (wasm `32221fc1…0012e3`) | `CBHBPJH237GI75PXO45KVFAC3ELD6QHSLP2UEG633IIRNYCTALTDC2HM` |
| AEGRWA SAC | `CCGVYV5B3IB7QX73T2FUWVGB2XUA32C2PDIKIE2IHSHG6TQN5TJF33WO` |
| BLND SAC | `CACX5OZ4VDLFVTXQUHF6YTJBU2BYDIULUDG45QJFJD4XSPTBP4LFA3XP` |
| USDC SAC | `CB7LSXPDAUPX735OLJ2YBBXRM7Q64NWEZJA6BEZWFBWJC5EGJ6YUUL4Z` |
| comet LP | `CCL5JTDS4VLSY2KYY7QILIPI6OSWGF64AM2XDZ64YR5TMTGWWG5A63T7` |
| emitter | `CAPI75LVCVK2JEWDXZQDR34HTEOYDKPM54UCDLLQZKBVU6NPOSCZHHDH` |
| pool factory | `CBWYF5JJZXUQJRRE7HKEM4T4LCKGHQIX7O2TZB7SDSAJPG6QVA3735JZ` |
| backstop | `CBYXNDEE25HJGF2NB2U63XP4ULKDNA7TVOUVKFPJCBRUFJAXYTMTPZG6` |
| pool "AegisFi RWA" | `CCYAMV2ENA4RNOC6YG5O5UAPWFKVY52ON6J4N2JVBLXLWPWJGWHBL2DP` |

Adapter admin and `ref_updater()`: the multisig `GCL2ZX4I…AK7WPGAY`; guardian
`GBXB5ODY…TRBE6Y`. Pool admin: the multisig. AEGRWA: Guarded, ref 1.08, cap
200 bps, band 2,000, low band 1,000, window 3,600 s, max age 900 s, step 50 bps,
interval 3,600 s; USDC Fixed. Reserves: AEGRWA c 0.83, l 0, max_util 0.1,
supply cap 68,000; USDC c 0.95, max_util 0.5. B_max 62,174.30 USDC. Demo borrow
5,000 USDC against 10,000 AEGRWA, HF 1.7928.

## 23. Asymmetric price rule (D14, 2026-12-06)

### 23.1 Contract

- `check_price`: `Inside` → clamp to the cap; `Below` → the price unchanged, at
  once, whatever the window holds; `Above` → the window's newest in-band
  record (capped) if `window_secs > 0`, else `None`. The window no longer
  covers the lower side. `bound_price` (`price`, `prices`) is unchanged.
- `lastprice` publishes `PriceBelowBand { #[topic] asset, price, ref_price,
  timestamp }` (event `price_below_band`) when it returns a guarded price
  below `ref × (1 − low_band)`. `low_band_bps` is now only that alert line.
  In-band reads still emit nothing.
- `set_ref_price`: a lower ref skips both `RefStepTooLarge` and
  `RefStepTooSoon`; a higher one keeps both. Every move records `RefStepAt`,
  so a fall restarts the interval for the next rise.
- Tests: `a_25_percent_crash_passes_at_once_and_is_reported`,
  `the_upper_side_is_unchanged_cap_then_breaker`,
  `ref_price_falls_25_percent_at_once_but_cannot_rise_25_percent`,
  `the_window_never_holds_back_a_drop`; parity vectors regenerated.

### 23.2 Off-chain

- Simulator (report 1.4.0, 15 scenarios): `adapter.ts` mirrors the contract.
  New `crash`: −25 % over 24 h in hourly steps, liquidators act hourly on a
  refilled book; through the adapter the price never drops out and the same
  15 positions are liquidated as with no adapter. `downward-push`, `nav-move`
  and `cascade` now show the window making no difference downward.
- Risk engine (report 1.5.0): the D12 measure uses no protected band
  (`downwardRule.safeHealthFactor = 1`); messages and the `low_band_bps` and
  `window_secs` rationales describe D14. USTRY: `DOWNWARD_UNBOUNDED` (as before).
- Monitor: `PRICE_BELOW_BAND` warning, at most hourly per asset
  (`BELOW_BAND_NOTIFY_SECS`); `pnpm status` `BELOW_LOW_BAND` text updated.
- Web: the adapter card, the Why AegisFi card "Asymmetric price rule", two
  test-backed quotes (25 % crash), Params labels. Who it's for: the risk-card
  panel reads the analyzer's USTRY mainnet card (`/api/example-card`; a live
  run on 2026-12-05 gave the same rows: freeze and SAC admin warn, clawback
  bad, depth ok at ~$297k within 5 % using the analyzer's own NO_MARKET /
  THIN_DEPTH rule, SEP-1 ok); the parameters panel shows the risk engine's
  proposal for it (`/api/recommend`: c_factor, max_util, supply cap, ceiling).
  Either falls back to fixed rows tagged "Illustrative" if it cannot be read.
  The lender panel notes "USDC leg only; total loss ≈ $10M incl. XLM." and,
  since its 11,140.97 is the Feb 22 replay (ceiling $1.071, c_factor 0.80, USTRY
  ≈ $1.05) while the proposal uses today's ref (≈ $1.08), says so under the
  chart; the lender card adds today's bound from the proposal
  (`analysis.bounds.maxBorrowUsd`, 68,000 × $1.1016 × 0.83 ≈ $62k). The
  parameters panel shows the RWA reserve's `l_factor` ("0 · not borrowable")
  instead of its `max_util`, which is inert while `l_factor = 0`.

### 23.3 Testnet redeploy after D14 (2026-12-06)

`deploy-oracles.ts` (adapter wasm changed; mock-oracle reused), `multisig-admin.ts`
(existing 2-of-3 account), then `setup-pool.ts --fresh`; `pnpm status` OK. The
D13 adapter and pool (§22.3) stay on chain with the old wasm.

| Contract | Address |
| --- | --- |
| mock-oracle (unchanged) | `CBYROHVWABLMB3TZYWQWVAL6GVILTWWFT6AEVFTQDQCOQEU23DE26RKI` |
| aegis-adapter (wasm `ab5974bb…420abe99`) | `CDAL5R33VYER5766HLBLSJ5TDXZ2PNNNYVZCNEBAOHNJIYYUPMPSKKXV` |
| AEGRWA SAC | `CCGVYV5B3IB7QX73T2FUWVGB2XUA32C2PDIKIE2IHSHG6TQN5TJF33WO` |
| BLND SAC | `CACX5OZ4VDLFVTXQUHF6YTJBU2BYDIULUDG45QJFJD4XSPTBP4LFA3XP` |
| USDC SAC | `CB7LSXPDAUPX735OLJ2YBBXRM7Q64NWEZJA6BEZWFBWJC5EGJ6YUUL4Z` |
| comet LP | `CDZYFMWBS2G7SXICUFQQH6TUATYG65BIVQQ6ATKZ6NCGC6V6WUJ4HCMP` |
| emitter | `CCE7ZW44Z2OZQWITLEBCLKIALQCHKU5G4MC2EEGP3KMUEJWYIF5QX7KG` |
| pool factory | `CBBGNAPIPGQSAK4UYLJEDESQLUDYPJN4L74GDYUNN37F74GO25RXDY47` |
| backstop | `CBEZX7YL5K2OVWGB72HE46QYVBQYM2K34LGSKDMM2SQYFSBSUWQW43JJ` |
| pool "AegisFi RWA" | `CDCX3V4FMACLT3AJYL6GLIVZNN2OGPONCFOXXMS3QYRHAYVDDDT3PIG2` |

Admins, guardian, asset configs and reserves are as in §22.3 (adapter admin and
`ref_updater()` = multisig, pool admin = multisig). Status: AEGRWA ref 1.08 →
Blend 1.08 in band, USDC fixed 1; B_max 62,174.30 USDC; demo borrow HF 1.7928.

## 24. Never silent: last good price, no pause, pool guard (D15, 2026-12-06)

Review of "Why AegisFi": two adapter paths answered `None` for a fresh price,
and Blend traps on `None` (§2), so both stopped **liquidations**: a pump held
above the hard band past the window (D1/D11), and the guardian's `pause`.
Decision: `docs/decisions/D15.md`.

### 24.1 Blend v2 pool status, verified (blend-contracts-v2 `0bf9b74`)

- `pool/src/pool/pool.rs:75-82` `require_action_allowed`, called for every
  request in `submit` (`pool/src/pool/actions.rs:141`):
  - `status > 1` blocks request types 4 (`Borrow`) and 9
    (`DeleteLiquidationAuction`);
  - `status > 3` blocks 0 (`Supply`) and 2 (`SupplyCollateral`);
  - nothing else is ever blocked by status: 1 `Withdraw`, 3
    `WithdrawCollateral`, 5 `Repay`, 6 `FillUserLiquidationAuction`,
    7 `FillBadDebtAuction`, 8 `FillInterestAuction` run in every status
    (request types: `pool/src/pool/actions.rs:23-34`).
  - `gulp` checks status as a borrow (`pool/src/pool/gulp.rs:22`).
- Creating a liquidation auction (`pool/src/auctions/auction.rs:75`
  `create_auction`) has no status check.
- `set_status` (`pool/src/pool/status.rs:81-113`) is admin only: 0 needs the
  backstop threshold and q4w < 50 %, 2 and 3 need q4w < 75 %, 4 always,
  anything else `BadRequest`.
- The permissionless `update_status` (`status.rs:25-60`) panics from 6 and 4
  (`StatusNotAllowed`); from 2 (admin on-ice) it only moves to 5 (frozen) when
  q4w ≥ 75 %, so nobody but the admin can lift status 2; from 0 it moves to 3
  when the threshold fails or q4w ≥ 50 %.
- Errors: `InvalidPoolStatus` = 1206, `StatusNotAllowed` = 1204.

**So:** in statuses 2–5 (on ice, frozen) no new borrowing, and liquidations,
repayment and withdrawals continue; frozen (4, 5) also stops supply. This is
the right lever for "stop lending against this asset now", and it needs no
`None`.

### 24.2 Adapter changes

- **Above the hard band** (`check_price`, `Band::Above`): the newest record not
  above the band, from the window history (`prices(asset, 12)`, when
  `window_secs > 0`) and from the stored `LastGood(asset)`, whichever is newer,
  clamped to the cap. With neither: the cap price with the source timestamp
  (`at_cap`). Never `None`. An overflowing source price is answered with the
  cap too.
- `LastGood(asset)` (persistent) is written by `lastprice` whenever the answer
  is `Some` and the source price is fresh and not above the band, only if newer
  than the stored one. It is used only while `ts ≤ now` and
  `now − ts < 86,400` (Blend's `InvalidPrice` limit). New views:
  `last_good_price(asset)`; `poke(asset)` = `lastprice` for a keeper.
  `extend_ttl` extends `LastGood` too.
- Event `price_above_band { asset, price, returned, ref_price, timestamp }`.
- Removed: `pause`, `unpause`, `is_paused`, `paused_assets`, the `Paused` key
  and its events. `None` remains only for no config (D3) and a missing,
  stale, future-dated or non-positive source price.
- Guardian rights are unchanged otherwise: `cancel_asset_config`,
  `cancel_source_oracle`, `cancel_ref_updater`. `cancel_guardian` is admin
  only; the admin handover is two-step and not queued. Test:
  `the_guardian_cannot_cancel_its_own_replacement_or_the_admin_transfer`.
- Tests (70): `a_pump_held_above_the_band_for_three_hours_never_halts_liquidations`
  (honest read at 0.945 stored, source pushed above the band for 3 h, a
  1,000-unit position against 800 USDC is liquidatable throughout; after 24 h
  the cap), `the_stored_last_good_price_follows_fresh_reads_and_a_keeper_can_poke_it`,
  `with_the_window_off_a_pump_falls_back_to_the_stored_price`,
  `there_is_no_pause_a_priced_asset_never_goes_silent`. Parity vectors gained a
  `stored` set (`AEGIS_WRITE_VECTORS=1 cargo test`).

### 24.3 Pool guard (`contracts/pool-guard`)

The Blend pool's admin. `pause_borrowing(caller)`: the admin or the adapter's
**current** guardian (read live from `adapter.guardian()`, so it follows the
7-day guardian queue) moves an active pool (0, 1) to 2; any other status is
left alone, so the guardian can never lift an admin freeze. `admin_call(fn,
args)`: the guard's admin (the multisig) forwards any pool admin call
(`set_status(0)`, `queue_set_reserve`, `update_pool`, `propose_admin`, …).
`accept_pool_admin` (anyone) completes the pool's `propose_admin(guard)`.
Its own admin moves in two steps. Tests (6) run against a mock pool with
Blend's auth and status rules.

`setup-pool.ts` step 11 deploys it, hands it the pool admin, then checks on
testnet: guardian `pause_borrowing` → status 2, a borrow simulation fails with
`#1206` while the adapter still prices the RWA, multisig `admin_call(set_status,
[0])` → status 0 and the borrow simulation succeeds.

### 24.4 Off-chain

- Simulator report 1.5.0, 16 scenarios. New `hold-above-band` (market −8 %,
  source pushed 2× for 3 h): `hold-aegis-read` keeps both underwater positions
  liquidatable throughout; `hold-aegis-unread` (nobody read before the push)
  answers the cap after 55 min (liquidations stop for 7,500 s); `hold-raw`
  stops them for the full 3 h. YieldBlox with a typical band: 11,140.97 USDC
  (was 0 with `None`), same as cap only. `breaker-attack`: 2 liquidated with
  the adapter, 0 without.
- `pnpm status` / `pnpm monitor`: no pause states; `ABOVE_HARD_BAND` describes
  the D15 answer; `PRICE_ABOVE_BAND` alert at most hourly per asset;
  `borrowing_paused` (pool guard) is an alert. **USDC peg:** the source
  oracle's USDC price is read for Fixed assets; outside 0.99–1.01 × ref →
  `FIXED_PEG_BREAK` (alert), no source price → `FIXED_PEG_UNMONITORED` (info).
  The testnet mock oracle gets a USDC price of 1.0 with every RWA price write.
  A borrowable reserve not in Fixed mode → `BORROWABLE_NOT_FIXED`: B_max is
  exact only on Fixed debt. The testnet pool lends only USDC (RWA `l_factor`
  0), so the D2 bound is exact there.
- Web: the "What makes us different" cards describe D15; D tags link to
  `/decisions/<id>` (rendered from `docs/decisions/*.md`, as `/methodology`
  renders `docs/METHODOLOGY.md`).
- CI: `stellar contract build` now runs before clippy and the tests, which
  import the built wasm.

### 24.5 Testnet redeploy after D15 (2026-12-06)

`stellar contract build`, `deploy-oracles.ts` (adapter wasm changed; mock-oracle
reused), `multisig-admin.ts --signers 3 --threshold 2` (existing account), then
`setup-pool.ts --fresh` (11 steps, 201 s; step 11 as in §24.3: on ice → borrow
`#1206`, adapter still answers 1.08 → `admin_call(set_status, [0])` → borrow
simulates again). `pnpm status`: OK, AEGRWA 1.08 in band, USDC fixed 1 with
source 1 (peg watched), B_max 62,174.30 USDC. The D14 adapter and pool (§23.3)
stay on chain with the old wasm.

| Contract | Address |
| --- | --- |
| mock-oracle (unchanged) | `CBYROHVWABLMB3TZYWQWVAL6GVILTWWFT6AEVFTQDQCOQEU23DE26RKI` |
| aegis-adapter (wasm `67ad2718…0021d1df`) | `CBNF7W66PXOGX25UXLEC342X7GMYIFZSO5E622BEO7VYO2RWZ7XVK3X5` |
| pool-guard (wasm `2c7e96a6…`) | `CDNSHW2MGP2TNRSA6LDKIZZO7ZPNA6L245BGTXYRWAG5Z2G4ZWR4D3OO` |
| AEGRWA SAC | `CCGVYV5B3IB7QX73T2FUWVGB2XUA32C2PDIKIE2IHSHG6TQN5TJF33WO` |
| BLND SAC | `CACX5OZ4VDLFVTXQUHF6YTJBU2BYDIULUDG45QJFJD4XSPTBP4LFA3XP` |
| USDC SAC | `CB7LSXPDAUPX735OLJ2YBBXRM7Q64NWEZJA6BEZWFBWJC5EGJ6YUUL4Z` |
| comet LP | `CDVX7M3VV27YOSEWJSUE5AFQI5WRRN7Q4SI32KTBG4FP324L32AM5C2W` |
| emitter | `CDREZWZAKPMUBR2GMVD6ZL2GPNTBMSTFVTXCFGY2GBEFJVGIT27AQ5NX` |
| pool factory | `CC3HAKYT72Z5RBZZPX4KF5AL34WWSWIOUCMKTCSD33EEOMNWGBKXAWDY` |
| backstop | `CDY6N5RQZ4FWCVD7U7PSOQ5TRO2YAB7LMG4DUNSOHHXZK5VZMUB7DPBN` |
| pool "AegisFi RWA" | `CAGDJUOHH7HYRGBKCHXL53QL5SLJWRHWMCCG7IPAXM3MD4GOXBDPELGB` |

Adapter admin and `ref_updater()` = multisig `GCL2ZX4I…AK7WPGAY`; guardian
`GBXB5ODY…TRBE6Y`; pool admin = pool-guard, whose admin is the multisig.

### 24.6 Keeper (`pnpm keeper`, 2026-12-06)

`scripts/testnet/src/keeper.ts` (pure part `keeper-core.ts`, 9 tests). Per
Guarded asset it pokes only when `poke` would store something (source price
positive, not in the future, within `max_age_secs`, not above the hard band:
the same comparison as `band_of`) and the source record is newer than the
stored `LastGood`, at least `AEGIS_KEEPER_REFRESH_SECS` (900) after it. Rounds
every `AEGIS_KEEPER_INTERVAL_SECS` (300). Missing or > 6 h old stored price
that cannot be refreshed: warning, `--once` exit 1. Key `KEEPER_SECRET`
(fees only; created and funded by friendbot when empty).

Testnet run: with the mock source 1,970 s old both rounds skipped ("poke would
store nothing"); after a fresh `set_price` the first round poked (tx
`ffffbc82…`, stored 1.08 at the new timestamp), the next one skipped ("already
the latest source record").

## 25. Panel review fixes (D16, 2026-12-06)

Decision text: `docs/decisions/D16.md`; governance: `GOVERNANCE.md` D16.

### 25.1 Adapter

| Change | Detail |
| --- | --- |
| `set_ref_price` on a `Fixed` asset | `FixedRefLocked` (#12); only `queue_asset_config` changes it |
| Downward `set_ref_price` | needs `new_ref × (10⁴ + cap_bps) ≥ p_src × 10⁴` for a fresh source price (`RefBelowSource` #13, pure fn `ref_covers_source`); with no fresh source, one `max_ref_step_bps` step per `min_ref_interval_secs` |
| `revoke_ref_updater(caller)` | admin or guardian; at once; event `ref_updater_revoked`; afterwards the admin signs (`NoRefUpdater` #14 where a pending one is required) |
| `lastprice` | writes nothing but TTL; emits `price_capped { asset, price, cap_price, ref_price, timestamp }` when clamped |
| `poke(asset)` | the only writer of `LastGood`: a fresh record, newer than the stored one, not above the hard band, stored as `min(price, cap)` (pure fn `storable`) |
| Below-band stand-in | a window record or stored price below `ref × (1 − low_band)` is used for at most `window_secs`, then the answer is raised to the low band (`usable_stored`, `last_good`) |
| Queues | `QueuedConfig.base_ref_price`: a Fixed target fails with `QueuedChangeStale` (#15) if the ref moved; a Guarded target applies with the live ref (amended 2026-12-12, §30.2); every queued item and admin proposal expires 7 days after its ETA (`QueuedChangeExpired` #16) |
| Source swap | the new source's `base()` must equal the old one (`InvalidSourceBase` #17); applying it clears every `LastGood` |
| `extend_ttl_range(start, count)` | TTL for a slice of the asset list |

Tests (`contracts/aegis-adapter/src/test.rs`) are listed in `D16.md`. Parity
vectors regenerated (`AEGIS_WRITE_VECTORS=1 cargo test`).

### 25.2 Pool guard

Errors: `NotAuthorized` #1, `NoPendingAdmin` #2, `PoolAdminViaQueue` #3,
`NothingQueued` #4, `TimelockNotExpired` #5, `QueuedChangeExpired` #6,
`WrongOracle` #7. `admin_call(fn_name, args)` refuses `propose_admin`; its
event `admin_call { fn_name, args }` carries the arguments. The pool's admin
moves only through `queue_pool_admin` (admin) → 7 days → `apply_pool_admin`
(anyone) → `accept_pool_admin`; `cancel_pool_admin` by the admin or the
guardian. Events `pool_admin_queued`, `pool_admin_proposed`,
`pool_admin_cancelled`. The constructor reads the pool's config and refuses
another oracle (`WrongOracle`).

### 25.3 Off-chain

- Simulator report 1.6.0, 20 scenarios: new `hold-in-band`, `dip-then-pin`,
  `ref-cut-rwa`, `ref-cut-usdc`.
- Risk config 1.5.0: `manipulation.downwardGridBps` / `downwardGridMaxBps`,
  `debtReserve.utilCeiling` / `smallShareOfFloor`, `poolScan.capBindsMinShare`.
  Issuer risk counts flags that are not locked (`ISSUER_FLAGS_MUTABLE`,
  `CLAWBACK_MAY_BE_ENABLED`); the gain of a pump is measured from
  `min(ref × (1 − stress), best ask, ref)`; a volatility override cannot go
  below the class floor (`VOLATILITY_OVERRIDE_FLOORED`).
- Pool scan: only status ≥ 4 softens severities; collateral cost at the fair
  price; a token's `name()` is kept only if the address is that asset's SAC.
- Analyzer: SEP-1 host must resolve only to public addresses, streamed
  100 KB cap, generic errors; SAC admin account key count
  (`adminKeysForMedium`); `HOLDER_CONCENTRATION_UNKNOWN`,
  `ORACLE_TIMESTAMP_IN_FUTURE`.
- Keeper: refresh 300 s (was 900); stores `min(price, cap)`; `--mock-feed`
  rewrites mock prices older than `max_age / 2`.
- Monitor: `CAPPED_STREAK` (15 min), `STORED_ABOVE_CAP`, `DIP_PINNED`,
  `FIXED_REF_CHANGED`, `LARGE_REF_DROP`, `POOL_RESERVE_CHANGE` (guard
  `admin_call` with `queue_set_reserve` / `set_reserve` / `update_pool`),
  `FIXED_PEG_UNMONITORED` (peg quote older than 1 h), `monitor_events_failing`;
  webhook retry queue; `--once` exits 1 on an alert.
- Web: secrets allowlist in `env.ts`, services only outside production,
  `x-forwarded-for` must be loopback, prepared-transaction key ignores the fee,
  `prepare` checks the pool came from our factory, 120 s route timeout,
  120 req/min per route, redacted errors, streamed body cap.
- Scripts: deterministic salts in `setup-pool.ts`, atomic `.env` writes,
  `deploy-oracles.ts` refuses to replace live contracts without `--force`.

### 25.4 Testnet redeploy after D16 (2026-12-07, protocol 30)

On the user's go-ahead: `stellar contract build`, `deploy-oracles.ts --force`
(since D16 `--force` replaces only the adapter; `--force-mock` also the mock,
which was reused), `multisig-admin.ts --signers 3 --threshold 2`,
`setup-pool.ts --fresh` (11 steps, 214 s; the pool guard's constructor accepted
the pool, whose oracle is the adapter; step 11: on ice → borrow `#1206`,
adapter still answers 1.08 → `admin_call(set_status, [0])` → borrow simulates
again). Demo position: 10,000 AEGRWA collateral, 5,000 USDC borrowed, HF 1.7928.
`keeper.ts --once --mock-feed`: first `poke` stored 1.08 (tx `6f3b42c7…`).
`pnpm status`: AEGRWA 1.08 in band, USDC fixed 1 (peg watched), B_max
62,174.30 USDC; one warning, `SOURCE_GAPS`, from the mock's unfed hours before
the setup (it clears once 12 fresh records exist, about an hour of `--mock-feed`).

| Contract | Address |
| --- | --- |
| mock-oracle (unchanged) | `CBYROHVWABLMB3TZYWQWVAL6GVILTWWFT6AEVFTQDQCOQEU23DE26RKI` |
| aegis-adapter (wasm `ab8885ce…cb8018a7`) | `CDS6LYFTJ5O2BVCOEWWU3M7MW2ENV44LRPCSNO5C4M6BICT3KJCXORCI` |
| pool-guard (wasm `1ee43296…`) | `CCASREYV7N7V4A73YDIS5A7D5PU36YVMMS2QI256DVHR6PKPQHRCSLUO` |
| AEGRWA SAC | `CCGVYV5B3IB7QX73T2FUWVGB2XUA32C2PDIKIE2IHSHG6TQN5TJF33WO` |
| BLND SAC | `CACX5OZ4VDLFVTXQUHF6YTJBU2BYDIULUDG45QJFJD4XSPTBP4LFA3XP` |
| USDC SAC | `CB7LSXPDAUPX735OLJ2YBBXRM7Q64NWEZJA6BEZWFBWJC5EGJ6YUUL4Z` |
| comet factory | `CD7NDQT3PNWUZKDHVRJ7O3LIE7EME3CG62Q6S26VKGC6YOSE7TAXUZB5` |
| comet LP | `CBKL3SFOIQDJKBHU7ELY5RKZUFDXEUUKF6DT4QP6P7A4Q4DUFPXXHKOJ` |
| emitter | `CANRLKDUDQMXS52JX4HFHXHL64WS34FCWYKSWPBZDUEGR4AIXQRUAKYK` |
| pool factory | `CDLEKCMRYBE7FLPXBQWUB3ZRHJTEORDMFK4MMRYW7XOXAVOSNXABGXC6` |
| backstop | `CAJE2ADYEGC5MC72XAWZE53OAJ5GHHB5KXAXS6DZMWO7S3VSR3M6ZR6C` |
| pool "AegisFi RWA" | `CCX56LDA3JYVSMRXHF7LVZRNB3RGB7BWKGCY322L7AEVQ4T7RD2PF263` |

Adapter admin and `ref_updater()` = multisig `GCL2ZX4I…AK7WPGAY`; guardian
`GBXB5ODY…TRBE6Y`; pool admin = pool-guard, whose admin is the multisig. The
D15 adapter and pool (§24.5) stay on chain with the old wasm; their mock price
is no longer fed, so that adapter answers `None`.

The analyzer example card and the mainnet pool-scan example were not
regenerated (they need mainnet network access).

## 26. Monitoring improvements (2026-12-06)

Requested list: D12 sudden-drop detection, D15 near-cap alarm and tighter
parameters, pool-admin tracking, D2 de-peg handling, D3 backup source and
recovery. Status report 1.1.0 (`scripts/testnet/src/status-checks.ts`); the
monitor raises the new findings like every other one.

| Code | Severity | Rule | Input |
| --- | --- | --- | --- |
| `SUDDEN_DROP` | alert; warning on volume ≥ $10,000 | newest source record ≥ 5% (`suddenDropBps` 500) below the previous one | source `prices(asset, 12)` |
| `DROP_ON_THIN_VOLUME` | alert | same, volume < `thinVolumeUsd` (10,000) in the last hour | Horizon `/trade_aggregations` (1 min buckets, counter volume as USD) for the markets in `AEGIS_MONITOR_MARKETS` |
| `NEAR_CAP` | warning | `ref × (1 + 0.8 × cap) < price ≤ cap` | source `lastprice` |
| `FIXED_PEG_DRIFT` | warning | Fixed asset quote outside 0.995–1.005 × ref, inside the 0.99–1.01 break band | source `lastprice` |
| `SOURCE_GAPS` | warning | a gap between consecutive source records > 3 × `resolution()` | source `prices`, `resolution` |
| `POOL_ADMIN_QUEUED` | alert | the pool guard has a queued pool-admin move | guard `queued_pool_admin` |

`SOURCE_STALE`, `SOURCE_NO_PRICE`, `SOURCE_READ_FAILED` and `FIXED_PEG_BREAK`
now name their runbooks (`GOVERNANCE.md` §3.6 source failure, §3.7 USDC
de-peg, §3.8 sudden drop). `pnpm status --guard`, `AEGIS_POOL_GUARD_ID`.

What was not built, and why:

- **Backup oracle / alternative USDC price (D3, D2).** Multi-source pricing is
  out of scope for this version (CLAUDE.md), and an on-chain fallback would be
  a new adapter wasm: the pool's oracle is immutable, so a new pool. Recovery
  stays manual: pool guard on ice, then `queue_source_oracle` (7 days, same
  base and decimals, D16). An alternative price for a Fixed asset would undo
  D2 (a push on USDC lowers every debt).
- **Tighter hard band (D15).** The hard band's width does not change the
  `hold-in-band` cost: a source held anywhere between the cap and the hard band
  is answered with the cap, so an attacker holds just above the cap whatever the
  band. The lever is the cap (`adapter.minCapBps` and the σ rule in
  `risk-config.json`); a tighter cap clamps honest rallies sooner, which values
  collateral below its market and can liquidate borrowers early. Left at the
  computed values; `NEAR_CAP` + `PRICE_CLAMPED` + `CAPPED_STREAK` measure it.
- **Pool-admin approval.** Already on chain since D16: every pool admin call
  goes through the guard (multisig), the admin itself moves only through the
  7-day `queue_pool_admin` (cancel: admin or guardian); the monitor alerts on
  `pool_admin_queued` / `pool_admin_proposed` events, `POOL_RESERVE_CHANGE`,
  and now on the queued state itself.


## 27. A second source for USTRY: RedStone's SEP-40 feed (mainnet, read 2026-12-07)

Read-only simulation on mainnet (ledger 65,869,045). Listed in the Stellar
docs' oracle providers page; feed contents read from the chain.

| Feed | Contract | decimals | base | resolution | USTRY | CETES |
| --- | --- | --- | --- | --- | --- | --- |
| RedStone SEP-40 | `CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF` | 8 | `Other(USD)` | 43,200 s | 1.082776 | 0.060431 |
| Reflector DEX (current source) | `CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M` | 14 | `Stellar(USDC SAC)` | 300 s | 1.080286 | 0.060446 |
| Reflector CEX/DEX | `CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN` | 14 | `Other(USD)` | 300 s | not listed | not listed |

- RedStone's USTRY records are 43,210 s apart and rise by about 0.0000053 per
  record (≈ 3.6 % a year): a NAV accrual, not a market price. A DEX push does
  not move it. Who supplies the NAV (Etherfuse or RedStone's own computation)
  is not stated on RedStone's or Stellar's pages.
- The latest USTRY record was about 9 h old at the read: with a 12 h heartbeat
  an adapter reading it needs `max_age_secs` ≥ ~13 h (still under Blend's 24 h).
- CETES records are minutes apart (deviation-triggered); USTRY's are not.
- `CA526Y2N…` (RedStone multi-feed adapter) does not answer SEP-40 calls
  (`MissingValue`): another interface.
- Not usable by the current adapter as is: it fixes `decimals()` from its
  source (8 ≠ 14, `queue_source_oracle` refuses), takes one source only, and
  its `max_age_secs` rules (< 86,400) allow it but the window logic assumes
  `resolution` near 300 s. Using it means a new adapter, hence a new pool.
- Chainlink (`CDQBHEUG…`, not SEP-40), Pyth (pull), Band (not SEP-40) and DIA
  (testnet only) list no USTRY feed on the pages read.
- History: Reflector's DEX feed answers `prices(asset, n)` with **n + 1**
  records up to n = 20 (21 records, 1.7 h) and `None` from n = 23; RedStone
  keeps 10 records (4 days) whatever n is asked. So the past cannot be
  backfilled: the comparison data has to be collected live. (The adapter asks
  for 12 and so may receive 13; its window filter is by time, so the effective
  window grows by at most one resolution.)

### 27.1 Cross-check tooling (2026-12-07)

- `pnpm status` / `pnpm monitor`: with `AEGIS_NAV_ORACLE` (a SEP-40 feed on
  the same network) and optional `AEGIS_NAV_ASSETS=LABEL=C...`, every Guarded
  source is compared with the NAV feed (`nav-core.ts compareToNav`):
  `NAV_DIVERGENCE` warning at 2 %, alert at 5 %, saying which way;
  `NAV_STALE` when the NAV is over 24 h old; `NAV_UNAVAILABLE` when the feed has
  no price. Status report 1.1.0. On testnet there is no NAV feed for our mock
  RWA, so these stay silent unless one is configured.
- `pnpm nav-watch` (`scripts/testnet/src/nav-watch.ts`): reads mainnet only
  (simulation, nothing signed). Each round, for USTRY and CETES, it reads
  Reflector DEX × RedStone USDC/USD (market in USD) and RedStone's NAV, and
  appends a `NavSample` line to `deployments/nav-watch.local.jsonl`.
  `--summary` gives per asset the spread, p95 |divergence|, warning/alert
  share and NAV cadence. First round (2026-12-07 08:39 UTC): USTRY market
  1.080170 vs NAV 1.082776 (33 k s old), −24 bps; CETES 0.060439 vs 0.060431,
  +1 bps.
- Design that uses it on chain: `docs/decisions/D17.md`, §28.

### 27.2 RedStone's trust model (mainnet, read 2026-12-07)

- The SEP-40 feed `CBMGLKUQ…WYRF` (wasm `5700be21…d04a`) has an `upgrade`
  function, `add_feed` / `update_feed` / `remove_feed` (remap an asset to
  another feed id), `set_resolution` and a two-step owner transfer.
- Its owner `GCXYXZHR…PLUFY` is a classic account: master weight 0, five
  signers weight 1, thresholds 3/3/3, so 3-of-5.
- Prices are written by `CA526Y2N…XUSG` (wasm `f0ccdffc…`, not SEP-40:
  `write_prices`, `read_price_data`, …), which needs RedStone packages signed
  by 3 distinct signers (`unique_signer_threshold` = 3). Same owner, same
  `upgrade`.
- Neither contract has a timelock: the owner can change the code or a feed
  mapping in one transaction. A consumer has to treat the feed as a trust root
  that can turn wrong at once. D17 is built so that this can only bring the
  adapter back to D16, never past it.

## 28. NAV confirmation of a fall (D17, 2026-12-07)

Decision: `docs/decisions/D17.md`. The user asked to build it "in the best and
most reliable way", which also lifted the "multi-source pricing out of scope"
line for this limited form: the second feed can only hold an unconfirmed fall
for a bounded time; it never sets the price, the ref or the cap.

### 28.1 Contract (`contracts/aegis-adapter`)

- Constructor: `__constructor(admin, guardian, source_oracle, nav_oracle: Option<Address>)`.
  A NAV oracle must have `decimals() ≤ 18` and `base()` equal to `Other(USD)`
  or to the source's base, else `InvalidNavOracle` (#18). Its decimals are
  stored (`NavDecimals`) and NAV prices are rescaled to the adapter's decimals.
- `AssetConfig` gains `nav_asset: NavAsset { Off, Feed(Asset) }`,
  `disagree_bps` (1..9999), `confirm_secs` (1..11 × source resolution),
  `nav_max_age_secs` (1..86399). With `Off` all three are 0. `Option<Asset>`
  as a contracttype field does not compile under testutils (ScVal `TryFrom`),
  hence the enum. A config with a feed needs a NAV oracle (`set_asset_config`
  and `queue_asset_config` check it, and the resolution bound).
- `lastprice` (Guarded, feed set): the D16 answer `a` is computed as before
  (`check_bands`). Only if `a < ref × (1 − disagree)` is the NAV read
  (`lastprice(feed)` on the NAV oracle, fresh within `nav_max_age_secs`, > 0,
  rescaled). `line = min(nav, ref) × (1 − disagree)`. If `a < line` and fewer
  than ⅔ (`CONFIRM_NUM/CONFIRM_DEN`) of the positive source records with
  timestamps in `[now − confirm_secs, now]` are below the line, the answer is
  `line` with `a`'s timestamp and `price_unconfirmed { asset, price, nav,
  answered, timestamp }` is published. No record reaching back to
  `now − confirm_secs`, no record in the span, no NAV, a stale or ≤ 0 NAV, a
  failing NAV call (`try_lastprice`) or an overflow → `a` unchanged. Band
  events come from `a`. A hold writes no storage.
- Governance: `queue_nav_oracle(Option<Address>)` → 7 days →
  `apply_nav_oracle` (anyone); `cancel_nav_oracle(caller)` admin or guardian;
  `None` removes the oracle. `nav_off(caller, asset)` admin or guardian sets
  the asset's NAV fields to Off/0 at once (`NoNavCheck` #19 if already off);
  turning it back on is a queued config. Views: `nav_oracle`,
  `queued_nav_oracle`, `nav_price(asset)` (rescaled, fresh NAV or `None`).
  Events `nav_oracle_queued`, `nav_oracle_set`, `nav_oracle_cancelled`,
  `nav_switched_off`.
- Tests: 96 adapter tests (16 `d17_*`, including a property test: the hold
  never lowers an answer and never exceeds `ref × (1 − disagree)`). Parity
  fixture gains a `nav` section: 1,500 pure vectors (seed `0x0D17_FEED`) and
  60 contract cases; `packages/simulator/src/adapter.ts` `checkPriceNav`
  matches them.

### 28.2 Simulator 1.7.0 (22 scenarios)

- `push-down-nav`: one 30 % record push below the NAV. D16: 20 positions
  wrongly liquidatable; D17: 0. A sustained push passes after 8 records
  (2,100 s at 300 s resolution).
- `nav-feed-fail`: a real 30 % fall. A lagging or pumped NAV delays it by
  ~2,100 s; a cut, stale, missing or marked-down NAV gives exactly D16
  (20 liquidated, bad debt 559.71).

### 28.3 Tooling

- `setup-pool.ts`: if the adapter has a NAV oracle, the RWA config gets
  disagree 300 bps, confirm `min(3,300, 11 × resolution)` s, NAV max age
  46,800 s; `writePrice` also writes the NAV mock.
- `deploy-oracles.ts`: second mock-oracle as the NAV feed
  (`MOCK_NAV_ORACLE_ID`, 8 decimals, resolution 43,200 s, `--force-nav`); the
  adapter constructor gets its address.
- `keeper.ts --mock-feed` also keeps the NAV mock at the ref.
- Status/monitor: `PRICE_UNCONFIRMED` (event, hourly; snapshot), `REF_NAV_GAP`
  (2 % warn, 5 % alert), `NAV_CHECK_WITHOUT_FEED`, `QUEUED_NAV_ORACLE`;
  `nav_switched_off` and `nav_oracle_set` events are alerts. With a D17
  adapter and no `AEGIS_NAV_ORACLE`, the NAV cross-check uses the adapter's
  `nav_price`.
- Runbook: `GOVERNANCE.md` §3.9.

### 28.4 Testnet redeploy after D17 (2026-12-07, protocol 30)

`stellar contract build`, `deploy-oracles.ts --force` (a
NAV mock is created when `MOCK_NAV_ORACLE_ID` is empty; price mock reused), `multisig-admin.ts --signers 3 --threshold 2`,
`setup-pool.ts --fresh`.

| Contract | Address |
| --- | --- |
| mock-oracle (unchanged) | `CBYROHVWABLMB3TZYWQWVAL6GVILTWWFT6AEVFTQDQCOQEU23DE26RKI` |
| NAV mock-oracle (8 decimals, 43,200 s) | `CANYTY54P2CGZJL5WZ7Z6HOEQ6GJG27RODF22I6JEPPFYMVQVP57MRMW` |
| aegis-adapter (wasm `c9abfa7f…d947360`) | `CBNKCYELQFTFG7PV4ZKSGGBLGAZ34XG3VYCCQOTEVYU3ZWZOJG6LEDVI` |
| pool-guard (wasm `1ee43296…`) | `CDVJM2XCL5V4WOHSXSZ4PBOW3PVQQZWTYYWR23CWEEPOWWVXGESUJLPQ` |
| comet factory | `CATFJQDBTVYGB47JWXX4GDEVZ4GL5KINFEZ6NQRKBCILCOQVLA3ECS5W` |
| comet LP | `CCXYM3Q3X63IOGOBUHLNW7XSPIGZ5UNK4CNSTFS3FPVVDBUBAEC3DPAO` |
| emitter | `CBGOOXAYM4QMYPXLOLDUJ4RPBQHZJTIP3IP5QOEIYOO6E7RRYWY3336F` |
| pool factory | `CDPST5QZBUCKHBVKBDHS32WBG5X3CRE7LKIIHVBG6ZESIRTSEANV4KFV` |
| backstop | `CDTP3XIUQCZBN5U7PQXKLB3DE23WTODDZBWDRNZT35UZLR5EFE5M2FKJ` |
| pool "AegisFi RWA" | `CAMDEL2JLTK6QSIV7QSHUGBULIBCNEARSQZUVOQWE2VDOX7PUFPXKLLG` |

AEGRWA, BLND and USDC SACs are those of §25.4. On chain: adapter
`nav_oracle()` = the NAV mock; AEGRWA config `nav_asset = Feed(AEGRWA)`,
`disagree_bps` 300, `confirm_secs` 3,300, `nav_max_age_secs` 46,800. Setup
237 s; same demo position as §25.4 (10,000 AEGRWA, 5,000 USDC, HF 1.7928,
B_max 62,174.30 USDC); step 11 (on ice → `#1206` → back to 0) passed.
`keeper.ts --once --mock-feed`: first `poke` stored 1.08 (tx `9e623389…`).

Live hold (2026-12-07 09:17 UTC): the mock was given one record at 0.756
(−30 %). `lastprice(AEGRWA)` answered 1.0476 = 1.08 × 0.97 with the source
timestamp; the sent call (tx `6dec6c14…`) published `price_below_band` and
`price_unconfirmed { price 0.756, nav 1.08, answered 1.0476 }`; `pnpm status`
gave `PRICE_UNCONFIRMED` (alert). The mock was then set back to 1.08 and the
status returned to in band.

Status report 1.2.0 adds `adapter.navOracle` and per asset `navCheck` and
`navPrice` (all optional; absent for an adapter from before D17).

The D16 adapter and pool (§25.4) stay on chain with the old wasm; they read the
same mock, so the D16 adapter keeps answering while the mock is fed.

## 29. Pool guard reserve limits (D18, 2026-12-07)

Decision: `docs/decisions/D18.md`. Blend v2 facts used (pool `contract.rs`,
same commit as §1): `queue_set_reserve(asset, metadata: ReserveConfig)` is
admin-only; `set_reserve(asset)` is permissionless after the queue's unlock
time; `cancel_set_reserve(asset)` is admin-only; `get_reserve(asset)` returns
`Reserve { asset, config, data, scalar }`. The guard reads `config` from that
map, so it does not depend on the `data` layout.

- `ReserveLimit { max_c_factor: u32, max_l_factor: u32, max_supply_cap: i128 }`,
  persistent `Limit(asset)`; queued loosening `QueuedLimit(asset) { limit, eta }`.
- `admin_call(pool fn = "queue_set_reserve")`: args must be exactly
  `(Address, ReserveConfig)` (`BadReserveArgs` #12), a limit must exist
  (`NoReserveLimit` #8), `c_factor`, `l_factor`, `supply_cap` within it
  (`ReserveOverLimit` #9). Other fields (`util`, rates, `enabled`) are free.
- `InvalidLimit` #11: `max_c_factor`/`max_l_factor` > 1e7 or a negative cap.
- Constructor: `(admin, pool, adapter, limits: Map<Address, ReserveLimit>)`;
  every listed reserve must have a limit and be within it.
- Testnet scripts: `blend.ts` `reserveLimitsScVal` (map keys sorted by contract
  id bytes, as Soroban requires) and `limitOf(reserve)`; `setup-pool.ts` step
  11 deploys the guard with the deployed configs as limits, then simulates a
  raised `c_factor` through `admin_call` and expects `#9`.
- Status report 1.3.0 (`scripts/testnet/src/status-checks.ts`):
  `RESERVE_NO_LIMIT` (alert), `RESERVE_OVER_LIMIT` (alert, `GOVERNANCE.md`
  §3.10), `RESERVE_LIMIT_QUEUED` (warning); `bMaxLimit` per reserve, the
  `B_max` the limits allow. An older guard without `reserve_limit` is read as
  "no limits known" (no finding).

Deployed 2026-12-12: see §30.1. (The earlier testnet guard `CDVJM2XC…` is the D17 one without limits.)

## 30. Standby on a source outage (D19, 2026-12-07)

Decision: `docs/decisions/D19.md`.

- `AssetConfig` gains `fallback_secs: u64`: 0 with `NavAsset::Off`; with a
  feed, `< 86,400` (Blend's price age limit, §2). Testnet setup uses 21,600.
- Pure `standby_price(config, stored, now, nav)` (`src/lib.rs`), used by
  `read_checked` when the source call fails or traps, returns `None`, or the
  D16/D17 path finds the price stale or `<= 0`. Conditions and answer: D19.md.
- Event `price_standby { asset, answered, last_good, nav, timestamp }`; the
  answer keeps `last_good`'s timestamp, so Blend's 24 h check also applies.
- `nav_off` sets `fallback_secs = 0`.
- TS copy: `packages/simulator/src/adapter.ts` `standbyPrice`; parity section
  `standby` (1,500 pure vectors + 40 contract cases) in
  `test/fixtures/adapter-vectors.json`. Scenario `source-outage` (report
  1.8.0, 23 scenarios).
- Monitor: `SOURCE_STANDBY` (status, alert; state `standby`), `PRICE_STANDBY`
  (event, at most hourly per asset).

### 30.1 Testnet redeploy after D18 and D19 (2026-12-12, protocol 30)

`stellar contract build`, `cargo test --workspace` (102 + 15 + 17 passed),
`deploy-oracles.ts --force` (adapter only; the two mocks were reused),
`multisig-admin.ts --signers 3 --threshold 2` (set_admin, then accept_admin by
2 of 3 keys), `setup-pool.ts --fresh` (all 11 steps, 236 s; `--fresh` because
the saved state belonged to the previous adapter, which also redeploys the
Blend stack and mock tokens).

| Contract | Address |
| --- | --- |
| mock-oracle, NAV mock-oracle | unchanged (§28.4) |
| aegis-adapter (wasm `d23fa061…ba1b`) | `CCYS7K73AENT2DBJ7ZSWRGXXQPCPTLXPAZI5TXTU5DCYLQDIAMSTKFKL` |
| pool-guard (wasm `7ab72a8b…cd22`) | `CCWQB7WXUF2KEULLQXDB75VXOLJL2QGPRTN2ZBGJQ2SFBLWJBAKZRWR2` |
| pool "AegisFi RWA" (Blend v2 wasm `a41fc53d…`) | `CBGMEYQA3CT72WCPQRUNPTYGBJKWWXHZSLAGLVCVHPIARG57ZQF722CF` |
| comet factory | `CCEOPJJIL22LGAW6GB4PNSYDWSYATAODJPDEFWADVL7AWHIHAHQ5GJ5V` |
| comet LP | `CAVJFENW2ECZDB7IPMBDFFMEUQ6RTPAR5AOCPVBSMC64VHNRDYR2YP2L` |
| emitter | `CDCCKWD6PAZ24N66RZERV2BLGXJLIYBNLTO7KJHQPIJUAOZST2YJQWGO` |
| pool factory | `CAJSOK3HXEQR2ZH4BUZNJLCS7AAHZPCMQZZFGOSKMIHRV2QUT5OUAC6M` |
| backstop | `CCD2CYGIL4QHSRL7PMQCBHZSVZUBEGBCZZMBQSR4V5XAEI7A6I5YCFIR` |

Checked live by setup step 11 and `pnpm status`: the pool is active (status 0)
with `oracle = adapter` and admin = pool-guard, guard admin = the 2-of-3
multisig, `guardian()` = the adapter's guardian. D18: a `queue_set_reserve`
raising AEGRWA's `c_factor` from 0.83 to 0.88 fails with `ReserveOverLimit`
(#9); `bMaxLimit` = `B_max` = 62,174.30. D19: AEGRWA's on-chain config has
`fallback_secs` 21,600 next to the D17 NAV check (300 bps, 3,300 s, 46,800 s).
Guardian `pause_borrowing` put the pool on ice (borrow fails with #1206,
`lastprice` still answers) and `admin_call(set_status, [0])` reopened it.
`pnpm status` ends in WARNING only for `SOURCE_GAPS` (the mock source went
unwritten for days before setup rewrote it) and an info `REF_NEVER_STEPPED`.

### 30.2 Adapter fixes and redeploy (2026-12-12, protocol 30)

Found by the project review: (1) `lastprice` read `LastGood` only on the
above-band and standby branches, so a transaction simulated inside the band
lacked it in its footprint if the source jumped above the band before it ran;
it now reads it on every guarded call. Measured on testnet with
`pnpm --filter @aegisfi/testnet-scripts footprint` (simulates `lastprice(AEGRWA)`
with the mock source in band, above the hard band and below the lower band,
then restores the price): the in-band and above-band footprints are the same
7 entries, so a transaction simulated in band still runs after a pump. A fall
below the lower band adds 2 entries (the NAV mock's instance and its `History`
record), because the D17 NAV check reads the NAV oracle only then; a
transaction simulated before such a fall must be simulated again. Reading the
NAV oracle on every call would close that, at a cross-contract call per borrow;
not done. (2) `lastprice` extends the `LastGood` TTL
while it exists (test `lastprice_keeps_the_stored_price_alive`). (3)
`apply_asset_config` keeps the live ref for guarded targets instead of
failing with `QueuedChangeStale`, so a moving ref no longer restarts the
7-day wait; a Fixed target still needs the ref unchanged since queueing.
`validate` and `nav_fields_fit` run again at apply time.

`cargo test --workspace` 103 + 15 + 17 passed. Same steps as §30.1
(`deploy-oracles.ts --force`, `multisig-admin.ts`, `setup-pool.ts --fresh`, 11
steps, 230 s). Addresses (the §30.1 pool, adapter and guard are superseded;
the mocks are unchanged):

| Contract | Address |
| --- | --- |
| aegis-adapter (wasm `f502fdde…4535b`) | `CAX3HQJN6XATZFS36V7NFHHIO3BGEM6PWBVSHX52IXXMLW2HPSJNNZGD` |
| pool-guard (wasm `7ab72a8b…cd22`) | `CDWMO7BNTV2FXEIJZNCIHW2DBT4GQ52WPEM57P2HKUL6OWU7TZXAVDMW` |
| pool "AegisFi RWA" | `CBCFMPVSOPFT7DUUF5PIXWLWOHEQ3DTFZKUNPTD52C4YQ4FE6EMLIGHW` |
| comet factory / comet LP | `CBXGBXU3ZM2IBEJLYLLEQ7GCBKHVKTEQ44ZY4CGGX3223CMTAJWLRMRA` / `CB6DSIOW774NDAO3UV557SUTMXBQFL6QAPUBIR43FUZRK4QCG2NXE4OE` |
| emitter / pool factory / backstop | `CCWR6YQKYJBXVKITQI5JHQJHEFK6RF5SIGBDLBTPF56F7J6VSDPZKAUD` / `CCCYKIDLSTS7WTD4AZXAUKF3A6XNSQT4JI7PX6W2ILLZDEKJWI75E4LS` / `CAKKIKW63MDUI4373ZKJIW3WNELJUGPWKSSVVWQJOA2Z7L5I5UJAFS42` |

Live checks in setup steps 9 and 11: demo borrow 5,000 USDC at health factor
1.7928, `B_max` 62,174.30; `queue_set_reserve` raising `c_factor` fails with
`ReserveOverLimit` (#9); guardian `pause_borrowing` gives #1206 on borrow
while `lastprice` still answers; `admin_call(set_status, [0])` reopens it.

## 31. Thin markets, Precept, pool table, audit (2026-12-07)

- **Thin market (owner's list g; monitor and risk engine, not the adapter).**
  Risk config 1.6.0 `supplyCap.volumeDays` (90) and `minTrades7d` (20): a new
  supply cap candidate `volume` = 90 days of the 7-day average daily volume,
  0 under 20 trades (`NO_TRADED_MARKET`, blocking); `THIN_MARKET` warning when
  it binds. USTRY mainnet example: candidate 71,369, cap unchanged at 68,000.
  Status: `THIN_MARKET` warning under $500 in the last 30 min
  (`marketVolume(..., 1800)`) or under 3 trades in the last hour.
- **Templar Precept:** `docs/PRECEPT.md` (oracle must answer in 7 decimals;
  the pool guard accepts Templar's `sep40-rescale-adapter` of the AegisFi
  adapter: `config().source` = adapter, no aliases, `decimals()` = 7).
- **Weekly pool table:** `pnpm pool-table` (risk-engine `src/table-cli.ts`, pure
  part `src/pool-table.ts`, schema `aegisfi.pool-safety-table` 1.0.0) scans the
  pools in `config/pool-table.json` whose code hash is a known Blend v2 pool
  hash (mainnet pools `a41fc53d…ec1350e`, read 2026-12-07; the v2 factory is
  `CDSYOAVX…R23G4QSU`, from blend-utils `mainnet.contracts.json`) and writes
  `apps/web/data/pool-table.json`, rendered at `/pools` with the disclaimer
  and a link to `/methodology`. 12 weeks of grades. Workflow
  `.github/workflows/pool-table.yml` (Mondays, artifact only; publishing is a
  manual copy + commit). First run 2026-12-07: YieldBloxV2 F, FixedV2 F (both
  on ice, backstop $0, a profitable pump if the oracle follows the listed AMM).
  Blend has no on-chain pool registry; pools are added to the list by hand.
- **Audit:** `docs/AUDIT.md` (Soroban Security Audit Bank needs SCF funding
  first; scope, priorities, package). Pilot drafts: `docs/outreach/` (not sent).
