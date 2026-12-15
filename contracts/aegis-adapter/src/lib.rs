#![no_std]
//! AegisFi Oracle Adapter.
//!
//! A SEP-40 oracle set as a Blend v2 pool's oracle. Blend calls only
//! `decimals()` and `lastprice(Asset::Stellar(..))` (docs/INTERFACES.md §2).
//! For each configured asset the adapter reads the source oracle (Reflector
//! Pulse on mainnet, `mock-oracle` on testnet), checks the price, and returns:
//!
//! 1. `None` if the asset has no config (D3), or the source has no price or fails.
//! 2. `None` if the latest price is older than `max_age_secs` or in the future.
//! 3. `None` if `price <= 0`.
//! 4. At or below the hard band (`price ≤ ref × (1 + hard_band)`): the price,
//!    clamped to the cap `ref × (1 + cap)`.
//! 5. Below the lower band (`ref × (1 − low_band)`): the price unchanged, at
//!    once, so liquidations keep running in a real drop (D14). `lastprice`
//!    publishes `price_below_band` for the monitor; nothing is held back.
//! 6. Above the hard band (D15): never `None`. The last good price, capped:
//!    the newest record at or below the hard band among the source records
//!    of the last `window_secs` (D11, window on) and the last good price
//!    stored by `poke` (a fresh answer at or below the hard band, stored
//!    clamped to the cap, at most 24 h old so Blend still accepts its
//!    timestamp). With neither, the cap price with the source timestamp.
//!    A fallback below the lower band stands in only while it is at most
//!    `window_secs` old; after that it is raised to `ref × (1 − low_band)`
//!    (D16), so one pushed-down record cannot be pinned for a day by holding
//!    the source above the band. `lastprice` publishes `price_above_band`. A
//!    price pushed above the band therefore cannot halt liquidations.
//! 7. The NAV check (D17), for an asset with `nav_asset` set: an answer below
//!    `ref × (1 − disagree)` and below `min(nav, ref) × (1 − disagree)` (the
//!    NAV line, NAV from the separate NAV oracle) passes only if at least ⅔
//!    of the source records of the last `confirm_secs` are below the line;
//!    otherwise `lastprice` answers the line and publishes `price_unconfirmed`.
//!    No NAV oracle, a stale, missing, zero or failing NAV, or too little
//!    source history all give the answer of steps 1–6: the NAV feed can only
//!    raise an answer during an unconfirmed fall, never above
//!    `ref × (1 − disagree)`, and never lower one. The admin or the guardian
//!    switches it off at once (`nav_off`); it comes back only through the queue.
//!
//! `lastprice` writes no storage except TTL extensions (D16): its footprint
//! does not depend on the source state, so a Blend transaction simulated
//! before a new source record cannot trap after it. `poke` (anyone, a keeper)
//! writes the last good price. A price clamped to the cap publishes
//! `price_capped`, so a source held just under the hard band is visible.
//!
//! A priced asset is never silenced on purpose: there is no pause (D15). New
//! borrowing is stopped with the Blend pool's own status (admin on-ice), which
//! leaves liquidations running (docs/INTERFACES.md §24); `contracts/pool-guard`
//! lets the guardian set it.
//!
//! Timestamps are passed through unchanged, so Blend's own 24 h check still
//! applies (D4). Assets in fixed mode (the debt asset, D2) return `ref_price`
//! with the current ledger time and never read the source.
//!
//! Invariant: every price this contract returns is at most `ref × (1 + cap)`.
//! With fixed-price debt, a borrower's debt against `supply_cap` units of
//! collateral is therefore bounded by `supply_cap × p_cap × c_factor`.
//!
//! Governance (D10, D13, D16): structural settings (a configured asset's
//! config, including `max_ref_step_bps` and `min_ref_interval_secs`, the
//! source oracle, the guardian and the ref updater) change only through a
//! queue with a 7-day delay, like Blend's own reserve changes; a queued change
//! expires 7 days after its ETA. The admin transfer takes two steps (D6) and
//! a proposal expires after 7 days. The one immediate change is a guarded
//! asset's `ref_price` move by the ref updater: up by at most
//! `max_ref_step_bps` of the current ref and at most once per
//! `min_ref_interval_secs`; down (D14, D16) at once as far as the fresh source
//! price allows (the new cap may not fall below it), or, with no fresh source
//! price, by one step per interval. A fixed asset's ref (the debt asset)
//! changes only through the queue (D16): an immediate move would value all
//! debt at any price. The guardian can cancel a queued config, source oracle
//! or ref updater change, never one that replaces the guardian itself (only
//! the admin cancels that) and never the admin transfer (D6, which is not
//! queued and needs the proposed admin's own signature). The admin or the
//! guardian can revoke a separate ref updater at once (D16): the role falls
//! back to the admin.

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, Address, Env, Symbol, Vec,
};

/// SEP-40 asset. Same name and shape as the spec, so its XDR equals Blend's
/// and Reflector's `Asset` (docs/INTERFACES.md §7).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// SEP-40 price record: `price` scaled by `10^decimals()`, `timestamp` in seconds.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

/// SEP-40 interface of the source oracle.
#[contractclient(name = "SourceOracleClient")]
pub trait SourceOracle {
    fn base(env: Env) -> Asset;
    fn assets(env: Env) -> Vec<Asset>;
    fn decimals(env: Env) -> u32;
    fn resolution(env: Env) -> u32;
    fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData>;
    fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>>;
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PriceMode {
    /// Read the source oracle and apply the checks.
    Guarded,
    /// Always return `ref_price` with the current ledger time (D2: the debt asset).
    Fixed,
}

/// Per-asset configuration. Prices are in the adapter's `decimals()`, which
/// equal the source oracle's decimals.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetConfig {
    pub mode: PriceMode,
    /// Reference price (e.g. NAV). Must be > 0.
    pub ref_price: i128,
    /// Prices above `ref × (1 + cap_bps / 10_000)` are clamped to it. Guarded only.
    pub cap_bps: u32,
    /// Upper band edge `ref × (1 + hard_band_bps / 10_000)`. Must be >= `cap_bps`. Guarded only.
    pub hard_band_bps: u32,
    /// Lower alert edge `ref × (1 − low_band_bps / 10_000)`, at most 10_000
    /// (10_000 = never). A price below it passes unchanged and `lastprice`
    /// publishes `price_below_band` (D14). Guarded only.
    pub low_band_bps: u32,
    /// Confirmation window (D11) for prices above the hard band, below
    /// 86_400: how far back to look for the last in-band record. 0 = off: a
    /// price above the hard band returns the cap price at once (D15). Guarded only.
    pub window_secs: u64,
    /// Latest prices older than this return `None`. 1..86_399 (Blend itself
    /// rejects > 86_400). Guarded only.
    pub max_age_secs: u64,
    /// Largest immediate `set_ref_price` move, in bps of the current ref (D10).
    /// At most `MAX_REF_STEP_BPS`.
    pub max_ref_step_bps: u32,
    /// Shortest time between two immediate `set_ref_price` steps of the asset
    /// (D13). At least `MIN_REF_INTERVAL_SECS`.
    pub min_ref_interval_secs: u64,
    /// The asset's id in the NAV oracle (D17). `Off` = no NAV check: a fall
    /// passes at once (D14). Guarded only; needs a NAV oracle.
    pub nav_asset: NavAsset,
    /// D17: a fall below `min(nav, ref) × (1 − disagree_bps / 10_000)` passes
    /// only once confirmed. 1..9_999 with `nav_asset`, else 0.
    pub disagree_bps: u32,
    /// D17: how far back the source records must confirm a fall. With
    /// `nav_asset`: 1..=(MAX_WINDOW_RECORDS − 1) × source resolution, else 0.
    pub confirm_secs: u64,
    /// D17: NAV records older than this are ignored (D16 then applies).
    /// With `nav_asset`: 1..86_399, else 0.
    pub nav_max_age_secs: u64,
    /// D19: standby. When the source has no usable price, for at most this
    /// long after the stored last good price, `lastprice` answers from that
    /// price and the NAV together (`standby_price`) instead of `None`. 0 =
    /// off (D3). With `nav_asset`: 0..86_399, else 0.
    pub fallback_secs: u64,
}

/// An asset's id in the NAV oracle (D17), or no NAV check. (A contract type
/// rather than `Option<Asset>`, which a `contracttype` field cannot hold.)
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum NavAsset {
    Off,
    Feed(Asset),
}

impl NavAsset {
    pub fn asset(&self) -> Option<&Asset> {
        match self {
            NavAsset::Off => None,
            NavAsset::Feed(a) => Some(a),
        }
    }
}

/// A queued config change for a configured asset.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QueuedConfig {
    pub config: AssetConfig,
    /// Ledger time from which `apply_asset_config` can apply it, until
    /// `eta + QUEUE_GRACE_SECS`.
    pub eta: u64,
    /// The live `ref_price` when the change was queued (D16). If the ref
    /// updater has moved the ref since, the queued snapshot is stale and
    /// `apply_asset_config` refuses it instead of restoring an old ref.
    pub base_ref_price: i128,
}

/// A queued NAV oracle change (D17). `None` removes the NAV oracle.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QueuedNavOracle {
    pub address: Option<Address>,
    pub eta: u64,
}

/// A queued source oracle or guardian change.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QueuedAddress {
    pub address: Address,
    pub eta: u64,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum AdapterError {
    /// The config fails validation (see `AssetConfig`).
    InvalidConfig = 1,
    /// The asset has no config.
    AssetNotConfigured = 2,
    /// The source oracle reports more than 18 decimals, or a new source
    /// reports other decimals than the adapter's.
    InvalidSourceDecimals = 3,
    /// `set_asset_config` for a new asset when `MAX_ASSETS` are configured.
    TooManyAssets = 4,
    /// `accept_admin` with no transfer proposed.
    NoPendingAdmin = 5,
    /// `set_asset_config` for an asset that already has a config: changes go
    /// through `queue_asset_config` (D10).
    AssetAlreadyConfigured = 6,
    /// `apply_*` or `cancel_*` with nothing queued.
    NothingQueued = 7,
    /// `apply_*` before the queued change's `eta`.
    TimelockNotExpired = 8,
    /// `set_ref_price` moves the ref by more than `max_ref_step_bps`.
    RefStepTooLarge = 9,
    /// `set_ref_price` less than `min_ref_interval_secs` after the last one.
    RefStepTooSoon = 10,
    /// The caller is neither the admin nor the guardian.
    NotAuthorized = 11,
    /// `set_ref_price` on a fixed asset (D16): its ref changes only through
    /// `queue_asset_config`.
    FixedRefLocked = 12,
    /// `set_ref_price` down so far that the new cap would be below the fresh
    /// source price (D16).
    RefBelowSource = 13,
    /// `revoke_ref_updater` while the admin already is the ref updater.
    NoRefUpdater = 14,
    /// `apply_asset_config` after the ref price moved since the change was queued.
    QueuedChangeStale = 15,
    /// `apply_*` or `accept_admin` more than `QUEUE_GRACE_SECS` after it became possible.
    QueuedChangeExpired = 16,
    /// A queued source oracle reports another base asset than the current one.
    InvalidSourceBase = 17,
    /// A NAV oracle (D17) with more than 18 decimals, or with a base other
    /// than `Other(USD)` or the source's base.
    InvalidNavOracle = 18,
    /// `nav_off` for an asset without a NAV check.
    NoNavCheck = 19,
    /// A queued source oracle whose resolution is too fine for the
    /// `confirm_secs` of an asset with a NAV check (D17): the adapter would
    /// not read enough records to confirm a fall and would fail open.
    InvalidSourceResolution = 20,
    /// The constructor was given the same address as admin and guardian: the
    /// guardian's veto only means something as a separate key (D10).
    SameAdminAndGuardian = 21,
    /// A queued source oracle has no positive price for a guarded asset: after
    /// the swap that asset would answer `None` and Blend would freeze it (D3).
    SourceDoesNotPriceAsset = 22,
}

/// Basis points in 1.
pub const BPS: i128 = 10_000;
/// Blend v2 rejects prices older than this (pool/src/pool/pool.rs:126).
pub const BLEND_MAX_PRICE_AGE_SECS: u64 = 86_400;
/// Most assets one adapter prices. The list lives in instance storage, which
/// every call loads, so it must stay small; a Blend pool has far fewer reserves.
pub const MAX_ASSETS: u32 = 64;
/// Delay of every queued change (D10): Blend's own reserve timelock (7 days).
pub const CONFIG_DELAY_SECS: u64 = 7 * 86_400;
/// How long a queued change (from its ETA) or an admin proposal (from when
/// it was made) stays applicable (D16). After that it must be queued again.
pub const QUEUE_GRACE_SECS: u64 = 7 * 86_400;
/// Lower limit of `min_ref_interval_secs` (1 hour): the fastest the ref
/// updater can move a ref is `max_ref_step_bps` per hour.
pub const MIN_REF_INTERVAL_SECS: u64 = 3_600;
/// Upper limit of `max_ref_step_bps` (10 %).
pub const MAX_REF_STEP_BPS: u32 = 1_000;
/// Source records read when the latest price is out of band (D11). With
/// Reflector's 300 s resolution this covers one hour; a longer `window_secs`
/// only looks at these records.
pub const MAX_WINDOW_RECORDS: u32 = 12;
/// D17: a fall is confirmed when at least `CONFIRM_NUM / CONFIRM_DEN` of the
/// source records of the last `confirm_secs` are below the NAV line.
pub const CONFIRM_NUM: u32 = 2;
pub const CONFIRM_DEN: u32 = 3;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 29 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    /// Proposed by `set_admin`, becomes admin on `accept_admin` (D6).
    PendingAdmin,
    /// Ledger time of the pending proposal (D16: it expires).
    PendingAdminAt,
    Guardian,
    QueuedGuardian,
    /// Who may call `set_ref_price` (D13). Unset means the current admin, so
    /// an admin transfer carries it until a separate updater is applied.
    RefUpdater,
    QueuedRefUpdater,
    SourceOracle,
    QueuedSource,
    Decimals,
    /// Configured assets, in configuration order.
    Assets,
    Config(Asset),
    QueuedConfig(Asset),
    /// Ledger time of the last immediate `set_ref_price`.
    RefStepAt(Asset),
    /// The last fresh source record at or below the hard band, clamped to the
    /// cap, stored by `poke` (D15, D16): the fallback for a price above it.
    LastGood(Asset),
    /// The NAV oracle (D17), if any, and its decimals.
    NavOracle,
    NavDecimals,
    QueuedNavOracle,
}

// -------------------------------------------------------------------------
// Events
// -------------------------------------------------------------------------

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetConfigSet {
    #[topic]
    pub asset: Asset,
    pub config: AssetConfig,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetConfigQueued {
    #[topic]
    pub asset: Asset,
    pub config: AssetConfig,
    pub eta: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetConfigCancelled {
    #[topic]
    pub asset: Asset,
    pub by: Address,
}

/// A guarded price below `ref × (1 − low_band)` that `lastprice` passed
/// through unchanged (D14): a real drop, a push down, or a stale `ref_price`.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceBelowBand {
    #[topic]
    pub asset: Asset,
    pub price: i128,
    pub ref_price: i128,
    pub timestamp: u64,
}

/// A guarded source price above `ref × (1 + hard_band)` (D15): `lastprice`
/// returned `returned` instead (the last in-band record, capped, or the cap).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceAboveBand {
    #[topic]
    pub asset: Asset,
    pub price: i128,
    pub returned: i128,
    pub ref_price: i128,
    pub timestamp: u64,
}

/// A guarded source price above the cap and at or below the hard band that
/// `lastprice` clamped to the cap (D16): a rise past the cap, or a source
/// held just under the hard band.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceCapped {
    #[topic]
    pub asset: Asset,
    pub price: i128,
    pub cap_price: i128,
    pub ref_price: i128,
    pub timestamp: u64,
}

/// A guarded fall below `min(nav, ref) × (1 − disagree)` that the source's
/// recent records do not confirm (D17): `lastprice` answered the NAV line
/// `answered` instead of `price`.
/// D19: the source had no usable price and `lastprice` answered from the
/// stored last good price and the NAV (`standby_price`).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceStandby {
    #[topic]
    pub asset: Asset,
    pub answered: i128,
    pub last_good: i128,
    pub nav: i128,
    pub timestamp: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceUnconfirmed {
    #[topic]
    pub asset: Asset,
    pub price: i128,
    pub nav: i128,
    pub answered: i128,
    pub timestamp: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NavOracleQueued {
    pub nav_oracle: Option<Address>,
    pub eta: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NavOracleSet {
    pub old_nav_oracle: Option<Address>,
    pub nav_oracle: Option<Address>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NavOracleCancelled {
    pub nav_oracle: Option<Address>,
    pub by: Address,
}

/// The admin or the guardian switched an asset's NAV check off (D17): falls
/// pass at once again (D14, D16) until a queued config turns it back on.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NavSwitchedOff {
    #[topic]
    pub asset: Asset,
    pub by: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RefPriceSet {
    #[topic]
    pub asset: Asset,
    pub old_ref_price: i128,
    pub ref_price: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SourceOracleQueued {
    pub source_oracle: Address,
    pub eta: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SourceOracleSet {
    pub old_source_oracle: Address,
    pub source_oracle: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SourceOracleCancelled {
    pub source_oracle: Address,
    pub by: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardianQueued {
    pub guardian: Address,
    pub eta: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardianSet {
    pub old_guardian: Address,
    pub guardian: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardianCancelled {
    pub guardian: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RefUpdaterQueued {
    pub ref_updater: Address,
    pub eta: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RefUpdaterSet {
    pub old_ref_updater: Address,
    pub ref_updater: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RefUpdaterCancelled {
    pub ref_updater: Address,
    pub by: Address,
}

/// The admin or the guardian revoked the separate ref updater (D16); the
/// role is back with the admin.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RefUpdaterRevoked {
    pub ref_updater: Address,
    pub by: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminProposed {
    pub admin: Address,
    pub pending_admin: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminSet {
    pub old_admin: Address,
    pub new_admin: Address,
}

// -------------------------------------------------------------------------
// Price checks (pure; the off-chain simulator mirrors these)
// -------------------------------------------------------------------------

/// Where a price sits relative to the bands.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Band {
    Below,
    Inside,
    Above,
}

/// `ref × (BPS + bps)`, the upper price limit scaled by `BPS`, or `None` on overflow.
fn scaled_limit(ref_price: i128, bps: u32) -> Option<i128> {
    ref_price.checked_mul(BPS.checked_add(bps as i128)?)
}

/// `ref × (BPS − bps)`, the lower price limit scaled by `BPS`, or `None` on overflow.
fn scaled_floor(ref_price: i128, bps: u32) -> Option<i128> {
    ref_price.checked_mul(BPS.checked_sub(bps as i128)?)
}

/// The cap price `floor(ref × (1 + cap))`.
pub fn cap_price(config: &AssetConfig) -> Option<i128> {
    Some(scaled_limit(config.ref_price, config.cap_bps)? / BPS)
}

/// The lower band edge `floor(ref × (1 − low_band))`.
pub fn floor_price(config: &AssetConfig) -> Option<i128> {
    Some(scaled_floor(config.ref_price, config.low_band_bps)? / BPS)
}

/// The band of a price: `None` for `price <= 0` or when a band limit
/// overflows (fail closed). A price whose `× BPS` overflows is above any band.
pub fn band_of(config: &AssetConfig, price: i128) -> Option<Band> {
    if price <= 0 {
        return None;
    }
    let upper = scaled_limit(config.ref_price, config.hard_band_bps)?;
    let Some(scaled) = price.checked_mul(BPS) else {
        return Some(Band::Above);
    };
    if scaled > upper {
        return Some(Band::Above);
    }
    if scaled < scaled_floor(config.ref_price, config.low_band_bps)? {
        return Some(Band::Below);
    }
    Some(Band::Inside)
}

/// A price at or below the hard band, clamped to the cap.
fn clamp_to_cap(config: &AssetConfig, data: PriceData) -> Option<PriceData> {
    let scaled = data.price.checked_mul(BPS)?;
    let cap_scaled = scaled_limit(config.ref_price, config.cap_bps)?;
    if scaled > cap_scaled {
        return Some(PriceData {
            price: cap_scaled / BPS,
            timestamp: data.timestamp,
        });
    }
    Some(data)
}

/// The cap price with `data`'s timestamp (D15: a price above the hard band).
fn at_cap(config: &AssetConfig, data: &PriceData) -> Option<PriceData> {
    Some(PriceData {
        price: cap_price(config)?,
        timestamp: data.timestamp,
    })
}

/// The cap only, for historical reads: `None` for `price <= 0`, the cap
/// price above the cap (including above the hard band, D15), else unchanged.
/// No staleness, no window, no lower band.
pub fn bound_price(config: &AssetConfig, data: PriceData) -> Option<PriceData> {
    if data.price <= 0 {
        return None;
    }
    match data.price.checked_mul(BPS) {
        Some(_) => clamp_to_cap(config, data),
        None => at_cap(config, &data),
    }
}

/// True for a positive price at or below the hard band (inside or below the
/// bands): one `lastprice` passes without a fallback.
fn not_above(config: &AssetConfig, price: i128) -> bool {
    matches!(
        band_of(config, price),
        Some(Band::Inside) | Some(Band::Below)
    )
}

/// The newest record of `history` at or below the hard band and no older
/// than `window_secs` at `now`. Below-band records count (D14: a drop is a
/// good price), so a pump after a real fall falls back to the fallen price.
pub fn last_good(config: &AssetConfig, history: &Vec<PriceData>, now: u64) -> Option<PriceData> {
    let mut best: Option<PriceData> = None;
    for r in history.iter() {
        if r.timestamp > now || now - r.timestamp > config.window_secs {
            continue;
        }
        if !not_above(config, r.price) {
            continue;
        }
        if best.as_ref().is_none_or(|b| r.timestamp > b.timestamp) {
            best = Some(r);
        }
    }
    best
}

/// The stored last good price if it can still stand in (D15): not in the
/// future, younger than Blend's 24 h limit, and at or below the hard band of
/// the current config. A stored price below the lower band is limited by
/// `check_price` (D16).
pub fn usable_stored(
    config: &AssetConfig,
    stored: Option<PriceData>,
    now: u64,
) -> Option<PriceData> {
    stored.filter(|r| {
        r.timestamp <= now
            && now - r.timestamp < BLEND_MAX_PRICE_AGE_SECS
            && not_above(config, r.price)
    })
}

/// The full guarded `lastprice` check (steps 2–6) of the latest source record
/// at ledger time `now`, without the NAV check (D16 behaviour). `history` and
/// `stored` are called only when the latest price is above the hard band:
/// `history` (window on only) returns the source's recent records (`None` if
/// the source cannot give them), `stored` the adapter's stored last good
/// price. Above the hard band the result is never `None` (D15).
pub fn check_price<F, G>(
    config: &AssetConfig,
    data: PriceData,
    now: u64,
    history: F,
    stored: G,
) -> Option<PriceData>
where
    F: FnOnce() -> Option<Vec<PriceData>>,
    G: FnOnce() -> Option<PriceData>,
{
    let mut history = Lazy::new(history);
    check_bands(config, data, now, &mut history, stored)
}

/// What the NAV check (D17) did to an answer.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Checked {
    /// What `lastprice` returns.
    pub out: PriceData,
    /// Set when an unconfirmed fall was held: the answer without the NAV
    /// check, and the NAV (in the adapter's decimals) that set the line.
    pub held: Option<(PriceData, i128)>,
}

/// `check_price` followed by the NAV check (D17). `nav` returns the NAV
/// record already rescaled to the adapter's decimals; it is called only when
/// the answer is below `ref × (1 − disagree)`. `history` is read at most once.
pub fn check_price_nav<F, G, N>(
    config: &AssetConfig,
    data: PriceData,
    now: u64,
    history: F,
    stored: G,
    nav: N,
) -> Option<Checked>
where
    F: FnOnce() -> Option<Vec<PriceData>>,
    G: FnOnce() -> Option<PriceData>,
    N: FnOnce() -> Option<PriceData>,
{
    let mut history = Lazy::new(history);
    let out = check_bands(config, data, now, &mut history, stored)?;
    match hold_unconfirmed(config, &out, now, nav, &mut history) {
        Some((held, nav_price)) => Some(Checked {
            out: held,
            held: Some((out, nav_price)),
        }),
        None => Some(Checked { out, held: None }),
    }
}

/// Calls `f` at most once and keeps its result.
struct Lazy<T, F: FnOnce() -> T> {
    f: Option<F>,
    v: Option<T>,
}

impl<T: Clone, F: FnOnce() -> T> Lazy<T, F> {
    fn new(f: F) -> Self {
        Lazy {
            f: Some(f),
            v: None,
        }
    }

    fn get(&mut self) -> T {
        if let Some(f) = self.f.take() {
            self.v = Some(f());
        }
        self.v.clone().unwrap()
    }
}

fn check_bands<F, G>(
    config: &AssetConfig,
    data: PriceData,
    now: u64,
    history: &mut Lazy<Option<Vec<PriceData>>, F>,
    stored: G,
) -> Option<PriceData>
where
    F: FnOnce() -> Option<Vec<PriceData>>,
    G: FnOnce() -> Option<PriceData>,
{
    if data.timestamp > now || now - data.timestamp > config.max_age_secs {
        return None;
    }
    match band_of(config, data.price)? {
        Band::Inside => clamp_to_cap(config, data),
        // A drop passes at once, unchanged (D14): it is below ref, so below the cap.
        Band::Below => Some(data),
        // A pump never silences the asset (D15): the newest last good price
        // (window or stored), else the cap. Either way at most the cap.
        Band::Above => {
            let from_window = if config.window_secs == 0 {
                None
            } else {
                history.get().and_then(|h| last_good(config, &h, now))
            };
            let from_store = usable_stored(config, stored(), now);
            let good = match (from_window, from_store) {
                (Some(w), Some(st)) => Some(if st.timestamp > w.timestamp { st } else { w }),
                (w, st) => w.or(st),
            };
            match good {
                Some(g) => clamp_to_cap(config, raise_old_drop(config, g, now)?),
                None => at_cap(config, &data),
            }
        }
    }
}

/// The NAV line `min(nav, ref) × (1 − disagree)` (D17), or `None` if it is
/// not positive or overflows.
pub fn nav_line(config: &AssetConfig, nav: i128) -> Option<i128> {
    let base = if nav < config.ref_price {
        nav
    } else {
        config.ref_price
    };
    let line = scaled_floor(base, config.disagree_bps)? / BPS;
    if line > 0 {
        Some(line)
    } else {
        None
    }
}

/// True if the source records confirm a fall below `line` (D17): at least
/// `CONFIRM_NUM / CONFIRM_DEN` of the positive records timestamped in
/// `[now − confirm_secs, now]` are below it. Also true (fail open) when the
/// records do not reach back to `now − confirm_secs` or none is in the span:
/// with too little history the fall passes, as in D16.
pub fn fall_confirmed(
    config: &AssetConfig,
    history: &Vec<PriceData>,
    now: u64,
    line: i128,
) -> bool {
    let from = now.saturating_sub(config.confirm_secs);
    let mut reaches_back = false;
    let mut total: u32 = 0;
    let mut below: u32 = 0;
    for r in history.iter() {
        if r.timestamp > now || r.price <= 0 {
            continue;
        }
        if r.timestamp <= from {
            reaches_back = true;
        }
        if r.timestamp >= from {
            total += 1;
            if r.price < line {
                below += 1;
            }
        }
    }
    !reaches_back || total == 0 || below * CONFIRM_DEN >= total * CONFIRM_NUM
}

/// The NAV check (D17) of an answer `out`: `Some((held, nav))` if a fall
/// below the NAV line is not confirmed by the source records, else `None`
/// (the answer stands). Anything missing (no NAV check, no fresh positive
/// NAV, no history, an overflow) gives `None`: the NAV can never make the
/// answer lower, and a NAV above the ref never lifts the line above
/// `ref × (1 − disagree)`, below the cap.
fn hold_unconfirmed<F, N>(
    config: &AssetConfig,
    out: &PriceData,
    now: u64,
    nav: N,
    history: &mut Lazy<Option<Vec<PriceData>>, F>,
) -> Option<(PriceData, i128)>
where
    F: FnOnce() -> Option<Vec<PriceData>>,
    N: FnOnce() -> Option<PriceData>,
{
    config.nav_asset.asset()?;
    if config.disagree_bps == 0 {
        return None;
    }
    // Cheap pre-check: no NAV read unless the answer is below ref × (1 − disagree).
    if out.price.checked_mul(BPS)? >= scaled_floor(config.ref_price, config.disagree_bps)? {
        return None;
    }
    let n = nav()?;
    if n.price <= 0 || n.timestamp > now || now - n.timestamp > config.nav_max_age_secs {
        return None;
    }
    let line = nav_line(config, n.price)?;
    if out.price >= line {
        return None;
    }
    if fall_confirmed(config, &history.get()?, now, line) {
        return None;
    }
    Some((
        PriceData {
            price: line,
            timestamp: out.timestamp,
        },
        n.price,
    ))
}

/// The standby answer (D19) when the source has no usable price: from the
/// stored last good price `stored` (written by `poke` from a fresh source
/// record, at most the cap) and the NAV, never from either alone.
///
/// - Off unless the asset has a NAV feed and `fallback_secs > 0`.
/// - `stored` must be positive, not in the future, at or below the hard band,
///   and at most `fallback_secs` old (an outage is bridged for a bounded time,
///   then the answer is `None` again, D3). Its timestamp is returned, so Blend
///   sees the age of the last real source price.
/// - The NAV (read only then) must be fresh within `nav_max_age_secs`,
///   positive, and at least `min(stored, ref) × (1 − disagree)`: a NAV that
///   disagrees by more than that gives `None`, so the NAV alone can lower the
///   answer by at most `disagree` below the last source price or the ref.
/// - The answer is `max(min(nav, stored), min(nav, ref) × (1 − disagree))`:
///   at most the stored price (so at most the cap, B_max unchanged) unless the
///   D17 NAV line holds a stored fall up, and the line is below
///   `ref × (1 − disagree)`, below the cap.
///
/// Returns the answer and the NAV used.
pub fn standby_price<N>(
    config: &AssetConfig,
    stored: Option<PriceData>,
    now: u64,
    nav: N,
) -> Option<(PriceData, i128)>
where
    N: FnOnce() -> Option<PriceData>,
{
    config.nav_asset.asset()?;
    if config.fallback_secs == 0 || config.disagree_bps == 0 {
        return None;
    }
    let s = stored?;
    if s.price <= 0
        || s.timestamp > now
        || now - s.timestamp > config.fallback_secs
        || !not_above(config, s.price)
    {
        return None;
    }
    let n = nav()?;
    if n.price <= 0 || n.timestamp > now || now - n.timestamp > config.nav_max_age_secs {
        return None;
    }
    let anchor = if s.price < config.ref_price {
        s.price
    } else {
        config.ref_price
    };
    // The NAV may not disagree with the last source price (or the ref) by more than `disagree`.
    if n.price.checked_mul(BPS)? < scaled_floor(anchor, config.disagree_bps)? {
        return None;
    }
    let low = if n.price < s.price { n.price } else { s.price };
    let line = nav_line(config, n.price)?;
    let price = if low > line { low } else { line };
    // `low <= stored <= cap` and `line < ref`: at most the cap, but clamp anyway.
    let out = clamp_to_cap(
        config,
        PriceData {
            price,
            timestamp: s.timestamp,
        },
    )?;
    Some((out, n.price))
}

/// `price` at `from` decimals in `to` decimals (rounded down), or `None` on overflow.
pub fn rescale(price: i128, from: u32, to: u32) -> Option<i128> {
    if from == to {
        Some(price)
    } else if from < to {
        price.checked_mul(10i128.checked_pow(to - from)?)
    } else {
        Some(price / 10i128.checked_pow(from - to)?)
    }
}

/// A fallback below the lower band that is older than `window_secs` is raised
/// to the lower band edge (D16). A record pushed down once and then pinned by
/// holding the source above the hard band stands in for at most the window.
fn raise_old_drop(config: &AssetConfig, g: PriceData, now: u64) -> Option<PriceData> {
    if band_of(config, g.price)? != Band::Below || now - g.timestamp <= config.window_secs {
        return Some(g);
    }
    let floor = floor_price(config)?;
    Some(PriceData {
        price: if g.price > floor { g.price } else { floor },
        timestamp: g.timestamp,
    })
}

/// What `poke` stores for a fresh guarded source record (D16): the record
/// clamped to the cap if it is at or below the hard band, else nothing.
pub fn storable(config: &AssetConfig, data: &PriceData, now: u64) -> Option<PriceData> {
    if data.timestamp > now || now - data.timestamp > config.max_age_secs {
        return None;
    }
    match band_of(config, data.price)? {
        Band::Above => None,
        _ => clamp_to_cap(config, data.clone()),
    }
}

/// The lowest ref a downward `set_ref_price` may set with a fresh source
/// price `p_src` (D16): the new cap `ref × (1 + cap)` may not fall below it.
/// Returns true if `new_ref` is allowed.
pub fn ref_covers_source(config: &AssetConfig, new_ref: i128, p_src: i128) -> bool {
    match (
        scaled_limit(new_ref, config.cap_bps),
        p_src.checked_mul(BPS),
    ) {
        (Some(cap_scaled), Some(src_scaled)) => cap_scaled >= src_scaled,
        _ => false,
    }
}

/// True if the cap of `new_ref` covers every positive, not-future record of
/// the source's recent history (D13): a downward `set_ref_price` may then skip
/// the step limit, because it cannot clip any price the source showed in that
/// window. `false` for no usable record: with nothing to compare, the cut is
/// rate-limited like any other.
pub fn ref_covers_records(
    config: &AssetConfig,
    new_ref: i128,
    records: &Vec<PriceData>,
    now: u64,
) -> bool {
    let mut any = false;
    for r in records.iter() {
        if r.price <= 0 || r.timestamp > now {
            continue;
        }
        any = true;
        if !ref_covers_source(config, new_ref, r.price) {
            return false;
        }
    }
    any
}

fn validate(config: &AssetConfig) -> bool {
    if config.ref_price <= 0
        || config.max_ref_step_bps > MAX_REF_STEP_BPS
        || config.min_ref_interval_secs < MIN_REF_INTERVAL_SECS
    {
        return false;
    }
    let nav_ok = match config.nav_asset {
        NavAsset::Off => {
            config.disagree_bps == 0
                && config.confirm_secs == 0
                && config.nav_max_age_secs == 0
                && config.fallback_secs == 0
        }
        NavAsset::Feed(_) => {
            config.mode == PriceMode::Guarded
                && config.disagree_bps > 0
                && (config.disagree_bps as i128) < BPS
                && config.confirm_secs > 0
                && config.nav_max_age_secs > 0
                && config.nav_max_age_secs < BLEND_MAX_PRICE_AGE_SECS
                && config.fallback_secs < BLEND_MAX_PRICE_AGE_SECS
        }
    };
    if !nav_ok {
        return false;
    }
    match config.mode {
        PriceMode::Fixed => {
            config.cap_bps == 0
                && config.hard_band_bps == 0
                && config.low_band_bps == 0
                && config.window_secs == 0
                && config.max_age_secs == 0
        }
        PriceMode::Guarded => {
            config.cap_bps <= config.hard_band_bps
                && config.low_band_bps as i128 <= BPS
                && config.window_secs < BLEND_MAX_PRICE_AGE_SECS
                && config.max_age_secs > 0
                && config.max_age_secs < BLEND_MAX_PRICE_AGE_SECS
                && scaled_limit(config.ref_price, config.hard_band_bps).is_some()
        }
    }
}

/// True if moving `old` to `new` stays within `step_bps` of `old`.
fn within_step(old: i128, new: i128, step_bps: u32) -> bool {
    let Some(diff) = new.checked_sub(old).and_then(|d| d.checked_abs()) else {
        return false;
    };
    match (diff.checked_mul(BPS), old.checked_mul(step_bps as i128)) {
        (Some(lhs), Some(rhs)) => lhs <= rhs,
        _ => false,
    }
}

// -------------------------------------------------------------------------
// Contract
// -------------------------------------------------------------------------

#[contract]
pub struct AegisAdapter;

#[contractimpl]
impl AegisAdapter {
    /// `decimals` is read once from the source and fixed (D5). `nav_oracle`
    /// (D17) is optional: a SEP-40 feed with at most 18 decimals whose base is
    /// `Other(USD)` or the source's base.
    pub fn __constructor(
        env: Env,
        admin: Address,
        guardian: Address,
        source_oracle: Address,
        nav_oracle: Option<Address>,
    ) {
        if admin == guardian {
            panic_with_error!(&env, AdapterError::SameAdminAndGuardian);
        }
        // One contract as both source and NAV would make the NAV check agree
        // with the very price it is meant to check (D17).
        if nav_oracle.as_ref() == Some(&source_oracle) {
            panic_with_error!(&env, AdapterError::InvalidNavOracle);
        }
        let decimals = SourceOracleClient::new(&env, &source_oracle).decimals();
        if decimals > 18 {
            panic_with_error!(&env, AdapterError::InvalidSourceDecimals);
        }
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Guardian, &guardian);
        s.set(&DataKey::SourceOracle, &source_oracle);
        s.set(&DataKey::Decimals, &decimals);
        s.set(&DataKey::Assets, &Vec::<Asset>::new(&env));
        if let Some(nav) = nav_oracle {
            let nav_decimals = check_nav_oracle(&env, &nav);
            s.set(&DataKey::NavOracle, &nav);
            s.set(&DataKey::NavDecimals, &nav_decimals);
        }
        extend_instance(&env);
    }

    // ---------------------------------------------------------------------
    // SEP-40: what Blend calls
    // ---------------------------------------------------------------------

    pub fn decimals(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Decimals).unwrap()
    }

    /// The checked price. No auth. Writes no storage except TTL extensions
    /// (D16). Events: `price_below_band` for a source price below the lower
    /// band (D14), `price_above_band` for a source price above the hard band
    /// (D15), `price_capped` for a source price clamped to the cap (D16),
    /// `price_unconfirmed` for a fall held at the NAV line (D17),
    /// `price_standby` for an answer from the stored price and the NAV while
    /// the source has no usable price (D19).
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        Self::read_checked(&env, &asset).map(|(out, _)| out)
    }
    /// `lastprice` and the fresh source record behind it (guarded only).
    fn read_checked(env: &Env, asset: &Asset) -> Option<(PriceData, Option<PriceData>)> {
        let config = read_config(env, asset)?;
        extend_instance(env);
        match config.mode {
            PriceMode::Fixed => Some((
                PriceData {
                    price: config.ref_price,
                    timestamp: env.ledger().timestamp(),
                },
                None,
            )),
            PriceMode::Guarded => {
                // try_ turns a failing or misbehaving source into `None` instead of a trap here.
                let src = source(env);
                let good_key = DataKey::LastGood(asset.clone());
                let now = env.ledger().timestamp();
                // The stored price is read on every call, not only on the branches
                // that use it: a transaction simulated inside the band must still
                // carry it in its footprint when the source jumps above the band
                // before it runs. Its TTL is extended while it exists, so a stopped
                // keeper cannot archive it under a later read.
                let stored_good = env.storage().persistent().get::<_, PriceData>(&good_key);
                if stored_good.is_some() {
                    extend_persistent(env, &good_key);
                }
                let data = match src.try_lastprice(asset) {
                    Ok(Ok(Some(data))) => data,
                    // D19: no source price at all: standby (or `None`, D3).
                    _ => {
                        return standby(env, asset, &config, now, stored_good)
                            .map(|out| (out, None))
                    }
                };
                let source_record = data.clone();
                let source_price = data.price;
                let checked = match check_price_nav(
                    &config,
                    data,
                    now,
                    || match src.try_prices(asset, &MAX_WINDOW_RECORDS) {
                        Ok(Ok(Some(records))) => Some(bounded_records(records)),
                        _ => None,
                    },
                    || stored_good.clone(),
                    || read_nav(env, config.nav_asset.asset()?),
                ) {
                    Some(c) => c,
                    // D19: a stale, non-positive or unusable source price: standby (or `None`, D3).
                    None => {
                        return standby(env, asset, &config, now, stored_good)
                            .map(|out| (out, None))
                    }
                };
                let out = checked.out;
                // The answer before the NAV check (D17), for the band events.
                let banded = match &checked.held {
                    Some((before, _)) => before.clone(),
                    None => out.clone(),
                };
                match band_of(&config, source_price) {
                    Some(Band::Above) => PriceAboveBand {
                        asset: asset.clone(),
                        price: source_price,
                        returned: out.price,
                        ref_price: config.ref_price,
                        timestamp: out.timestamp,
                    }
                    .publish(env),
                    Some(Band::Below) => PriceBelowBand {
                        asset: asset.clone(),
                        price: source_price,
                        ref_price: config.ref_price,
                        timestamp: out.timestamp,
                    }
                    .publish(env),
                    _ => {
                        if banded.price < source_price {
                            PriceCapped {
                                asset: asset.clone(),
                                price: source_price,
                                cap_price: banded.price,
                                ref_price: config.ref_price,
                                timestamp: out.timestamp,
                            }
                            .publish(env);
                        }
                    }
                }
                if let Some((before, nav)) = checked.held {
                    PriceUnconfirmed {
                        asset: asset.clone(),
                        price: before.price,
                        nav,
                        answered: out.price,
                        timestamp: out.timestamp,
                    }
                    .publish(env);
                }
                Some((out, Some(source_record)))
            }
        }
    }

    // ---------------------------------------------------------------------
    // SEP-40: the rest (Blend does not call these)
    // ---------------------------------------------------------------------

    /// The source oracle's base asset.
    pub fn base(env: Env) -> Asset {
        source(&env).base()
    }

    /// Configured assets: the only ones this adapter prices (D3).
    pub fn assets(env: Env) -> Vec<Asset> {
        env.storage().instance().get(&DataKey::Assets).unwrap()
    }

    /// The source oracle's resolution in seconds.
    pub fn resolution(env: Env) -> u32 {
        source(&env).resolution()
    }

    /// Historical price: the source record with the cap (`bound_price`),
    /// without the staleness check or the window. Fixed assets return
    /// `ref_price`. A timestamp after the current ledger time, asked for or
    /// returned by the source, gives `None`.
    pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        let config = read_config(&env, &asset)?;
        let now = env.ledger().timestamp();
        if timestamp > now {
            return None;
        }
        match config.mode {
            PriceMode::Fixed => Some(PriceData {
                price: config.ref_price,
                timestamp,
            }),
            PriceMode::Guarded => match source(&env).try_price(&asset, &timestamp) {
                Ok(Ok(Some(data))) if data.timestamp <= now => bound_price(&config, data),
                _ => None,
            },
        }
    }

    /// Recent source records, newest first, each bounded like `price`; records
    /// with `price <= 0` or timestamped in the future are dropped. Fixed
    /// assets return one record.
    pub fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>> {
        let config = read_config(&env, &asset)?;
        if records == 0 {
            return None;
        }
        let mut out = Vec::new(&env);
        match config.mode {
            PriceMode::Fixed => {
                out.push_back(PriceData {
                    price: config.ref_price,
                    timestamp: env.ledger().timestamp(),
                });
            }
            PriceMode::Guarded => {
                let raw = match source(&env).try_prices(&asset, &records.min(MAX_WINDOW_RECORDS)) {
                    Ok(Ok(Some(raw))) => bounded_records(raw),
                    _ => return None,
                };
                let now = env.ledger().timestamp();
                for data in raw.iter().filter(|d| d.timestamp <= now) {
                    if let Some(bounded) = bound_price(&config, data) {
                        out.push_back(bounded);
                    }
                }
            }
        }
        if out.is_empty() {
            None
        } else {
            Some(out)
        }
    }

    // ---------------------------------------------------------------------
    // Asset configs (D10)
    // ---------------------------------------------------------------------

    /// First config of a new asset, applied at once. Until then the asset
    /// returns `None`, so no pool can use it. A configured asset changes only
    /// through `queue_asset_config` (`AssetAlreadyConfigured`).
    pub fn set_asset_config(env: Env, asset: Asset, config: AssetConfig) {
        Self::admin(env.clone()).require_auth();
        if !validate(&config) || !nav_fields_fit(&env, &config) {
            panic_with_error!(&env, AdapterError::InvalidConfig);
        }
        if read_config(&env, &asset).is_some() {
            panic_with_error!(&env, AdapterError::AssetAlreadyConfigured);
        }
        let mut assets = Self::assets(env.clone());
        if assets.len() >= MAX_ASSETS {
            panic_with_error!(&env, AdapterError::TooManyAssets);
        }
        assets.push_back(asset.clone());
        env.storage().instance().set(&DataKey::Assets, &assets);
        write_config(&env, &asset, &config);
        extend_instance(&env);
        AssetConfigSet { asset, config }.publish(&env);
    }

    /// Queue a new config for a configured asset. It can be applied
    /// `CONFIG_DELAY_SECS` later; a new queue replaces the queued one.
    pub fn queue_asset_config(env: Env, asset: Asset, config: AssetConfig) {
        Self::admin(env.clone()).require_auth();
        if !validate(&config) || !nav_fields_fit(&env, &config) {
            panic_with_error!(&env, AdapterError::InvalidConfig);
        }
        let Some(current) = read_config(&env, &asset) else {
            panic_with_error!(&env, AdapterError::AssetNotConfigured);
        };
        let eta = env.ledger().timestamp() + CONFIG_DELAY_SECS;
        let key = DataKey::QueuedConfig(asset.clone());
        let queued = QueuedConfig {
            config: config.clone(),
            eta,
            base_ref_price: current.ref_price,
        };
        env.storage().persistent().set(&key, &queued);
        extend_persistent(&env, &key);
        extend_instance(&env);
        AssetConfigQueued { asset, config, eta }.publish(&env);
    }

    /// Apply a queued config once its `eta` has passed, until
    /// `eta + QUEUE_GRACE_SECS`. Anyone can call it: the admin approved the
    /// content when queueing it. The queued `ref_price` is never applied: the
    /// live ref stays, so an old snapshot cannot restore an old ref (D16) and
    /// the `ref_updater` moving the ref meanwhile cannot make the change stale
    /// again and again (it restarted the 7-day wait). `base_ref_price` is kept
    /// for storage compatibility only.
    pub fn apply_asset_config(env: Env, asset: Asset) {
        let key = DataKey::QueuedConfig(asset.clone());
        let Some(queued) = env.storage().persistent().get::<_, QueuedConfig>(&key) else {
            panic_with_error!(&env, AdapterError::NothingQueued);
        };
        check_eta(&env, queued.eta);
        let Some(live) = read_config(&env, &asset) else {
            panic_with_error!(&env, AdapterError::AssetNotConfigured);
        };
        let mut config = queued.config;
        if config.mode == PriceMode::Fixed {
            // A Fixed ref moves only through this queue (D16), so the queued
            // ref is the content: refuse it if the ref moved since queueing.
            if live.ref_price != queued.base_ref_price {
                panic_with_error!(&env, AdapterError::QueuedChangeStale);
            }
        } else {
            config.ref_price = live.ref_price;
        }
        // The queue-time checks again: the NAV oracle or the source may have
        // changed in the 7 days.
        if !validate(&config) || !nav_fields_fit(&env, &config) {
            panic_with_error!(&env, AdapterError::InvalidConfig);
        }
        env.storage().persistent().remove(&key);
        write_config(&env, &asset, &config);
        extend_instance(&env);
        AssetConfigSet { asset, config }.publish(&env);
    }

    /// Drop a queued config. The admin or the guardian (`caller`) can.
    pub fn cancel_asset_config(env: Env, caller: Address, asset: Asset) {
        require_admin_or_guardian(&env, &caller);
        let key = DataKey::QueuedConfig(asset.clone());
        if !env.storage().persistent().has(&key) {
            panic_with_error!(&env, AdapterError::NothingQueued);
        }
        env.storage().persistent().remove(&key);
        extend_instance(&env);
        AssetConfigCancelled { asset, by: caller }.publish(&env);
    }

    /// Move a guarded asset's reference price at once, with no timelock
    /// (D13, D14, D16): the ref updater only.
    ///
    /// * Up: by at most `max_ref_step_bps` of the current ref and at most once
    ///   per `min_ref_interval_secs` after the last move in either direction;
    ///   larger rises go through `queue_asset_config`.
    /// * Down, with a fresh source price (`max_age_secs`): at once, as far as
    ///   the new cap `ref × (1 + cap)` stays at or above that price, so the
    ///   ref can follow a real fall in NAV but cannot drag the answer below
    ///   the market (`RefBelowSource`).
    /// * Down, with no fresh source price: like a rise, one step per interval.
    ///
    /// A fixed asset's ref changes only through the queue (`FixedRefLocked`).
    pub fn set_ref_price(env: Env, asset: Asset, ref_price: i128) {
        Self::ref_updater(env.clone()).require_auth();
        let Some(mut config) = read_config(&env, &asset) else {
            panic_with_error!(&env, AdapterError::AssetNotConfigured);
        };
        if config.mode == PriceMode::Fixed {
            panic_with_error!(&env, AdapterError::FixedRefLocked);
        }
        let old_ref_price = config.ref_price;
        config.ref_price = ref_price;
        if !validate(&config) {
            panic_with_error!(&env, AdapterError::InvalidConfig);
        }
        let now = env.ledger().timestamp();
        let step_key = DataKey::RefStepAt(asset.clone());
        let fresh_source = if ref_price < old_ref_price {
            match source(&env).try_lastprice(&asset) {
                Ok(Ok(Some(d)))
                    if d.price > 0
                        && d.timestamp <= now
                        && now - d.timestamp <= config.max_age_secs =>
                {
                    Some(d.price)
                }
                _ => None,
            }
        } else {
            None
        };
        let stepped = match (ref_price > old_ref_price, fresh_source) {
            (false, Some(p_src)) => {
                if !ref_covers_source(&config, ref_price, p_src) {
                    panic_with_error!(&env, AdapterError::RefBelowSource);
                }
                // A cut is free only if it also covers every record of the
                // source's recent window, not just the latest one. Else a
                // ref updater could cut to `p_src / (1 + cap)` at a dip, and
                // the recovering source would be clipped at the low cap
                // (wrongful liquidations). A cut the window does not back is
                // one step per interval, like a cut with no fresh source.
                let covered = match source(&env).try_prices(&asset, &MAX_WINDOW_RECORDS) {
                    Ok(Ok(Some(records))) => {
                        ref_covers_records(&config, ref_price, &bounded_records(records), now)
                    }
                    _ => false,
                };
                !covered
            }
            (true, _) | (false, None) => true,
        };
        if stepped && ref_price != old_ref_price {
            if !within_step(old_ref_price, ref_price, config.max_ref_step_bps) {
                panic_with_error!(&env, AdapterError::RefStepTooLarge);
            }
            if let Some(last) = env.storage().persistent().get::<_, u64>(&step_key) {
                if now < last.saturating_add(config.min_ref_interval_secs) {
                    panic_with_error!(&env, AdapterError::RefStepTooSoon);
                }
            }
        }
        env.storage().persistent().set(&step_key, &now);
        extend_persistent(&env, &step_key);
        write_config(&env, &asset, &config);
        extend_instance(&env);
        RefPriceSet {
            asset,
            old_ref_price,
            ref_price,
        }
        .publish(&env);
    }

    // ---------------------------------------------------------------------
    // Source oracle and guardian (D10)
    // ---------------------------------------------------------------------

    /// Queue a new source oracle. On apply it must report the adapter's
    /// `decimals()` (Blend's thresholds are in those decimals).
    pub fn queue_source_oracle(env: Env, source_oracle: Address) {
        Self::admin(env.clone()).require_auth();
        let eta = env.ledger().timestamp() + CONFIG_DELAY_SECS;
        env.storage().instance().set(
            &DataKey::QueuedSource,
            &QueuedAddress {
                address: source_oracle.clone(),
                eta,
            },
        );
        extend_instance(&env);
        SourceOracleQueued { source_oracle, eta }.publish(&env);
    }

    /// Apply a queued source oracle once its `eta` has passed (anyone can call).
    pub fn apply_source_oracle(env: Env) {
        let queued = take_queued(&env, &DataKey::QueuedSource);
        if Some(&queued.address) == Self::nav_oracle(env.clone()).as_ref() {
            panic_with_error!(&env, AdapterError::InvalidNavOracle);
        }
        let next = SourceOracleClient::new(&env, &queued.address);
        if next.decimals() != Self::decimals(env.clone()) {
            panic_with_error!(&env, AdapterError::InvalidSourceDecimals);
        }
        // Same base (D16): prices of another base would be read as if in the
        // old one. A current source that fails cannot be compared; it is
        // being replaced, and the admin approved the new one 7 days ago.
        if let Ok(Ok(old_base)) = source(&env).try_base() {
            if next.base() != old_base {
                panic_with_error!(&env, AdapterError::InvalidSourceBase);
            }
        }
        // D17: every NAV-checked asset needs `confirm_secs` to fit in the
        // records read from the new source; else the check fails open.
        let next_resolution = next.resolution() as u64;
        for asset in Self::assets(env.clone()).iter() {
            if let Some(config) = Self::asset_config(env.clone(), asset.clone()) {
                if config.nav_asset != NavAsset::Off
                    && config.confirm_secs > (MAX_WINDOW_RECORDS as u64 - 1) * next_resolution
                {
                    panic_with_error!(&env, AdapterError::InvalidSourceResolution);
                }
                // The new source must price every guarded asset (a positive
                // price, however old: a late record is the keeper's concern,
                // a missing asset is a frozen Blend reserve). Fixed assets
                // never ask the source (D2).
                if config.mode == PriceMode::Guarded {
                    match next.try_lastprice(&asset) {
                        Ok(Ok(Some(d))) if d.price > 0 => {}
                        _ => panic_with_error!(&env, AdapterError::SourceDoesNotPriceAsset),
                    }
                }
            }
        }
        let s = env.storage().instance();
        let old_source_oracle: Address = s.get(&DataKey::SourceOracle).unwrap();
        s.set(&DataKey::SourceOracle, &queued.address);
        // The old source's last good prices must not stand in for the new one.
        for asset in Self::assets(env.clone()).iter() {
            env.storage().persistent().remove(&DataKey::LastGood(asset));
        }
        extend_instance(&env);
        SourceOracleSet {
            old_source_oracle,
            source_oracle: queued.address,
        }
        .publish(&env);
    }

    /// Drop a queued source oracle. The admin or the guardian can.
    pub fn cancel_source_oracle(env: Env, caller: Address) {
        require_admin_or_guardian(&env, &caller);
        let s = env.storage().instance();
        let Some(queued) = s.get::<_, QueuedAddress>(&DataKey::QueuedSource) else {
            panic_with_error!(&env, AdapterError::NothingQueued);
        };
        s.remove(&DataKey::QueuedSource);
        extend_instance(&env);
        SourceOracleCancelled {
            source_oracle: queued.address,
            by: caller,
        }
        .publish(&env);
    }

    /// Queue a new guardian.
    pub fn queue_guardian(env: Env, guardian: Address) {
        let admin = Self::admin(env.clone());
        admin.require_auth();
        // The guardian is a second key (D10): never the admin's own.
        if guardian == admin {
            panic_with_error!(&env, AdapterError::SameAdminAndGuardian);
        }
        let eta = env.ledger().timestamp() + CONFIG_DELAY_SECS;
        env.storage().instance().set(
            &DataKey::QueuedGuardian,
            &QueuedAddress {
                address: guardian.clone(),
                eta,
            },
        );
        extend_instance(&env);
        GuardianQueued { guardian, eta }.publish(&env);
    }

    /// Apply a queued guardian once its `eta` has passed (anyone can call).
    pub fn apply_guardian(env: Env) {
        let queued = take_queued(&env, &DataKey::QueuedGuardian);
        let s = env.storage().instance();
        // The admin may have changed since the guardian was queued.
        if Some(queued.address.clone()) == s.get::<_, Address>(&DataKey::Admin) {
            panic_with_error!(&env, AdapterError::SameAdminAndGuardian);
        }
        let old_guardian: Address = s.get(&DataKey::Guardian).unwrap();
        s.set(&DataKey::Guardian, &queued.address);
        extend_instance(&env);
        GuardianSet {
            old_guardian,
            guardian: queued.address,
        }
        .publish(&env);
    }

    /// Drop a queued guardian. Admin only: a guardian cannot block its own
    /// replacement (`require_admin_or_guardian` is deliberately not used here).
    pub fn cancel_guardian(env: Env) {
        Self::admin(env.clone()).require_auth();
        let s = env.storage().instance();
        let Some(queued) = s.get::<_, QueuedAddress>(&DataKey::QueuedGuardian) else {
            panic_with_error!(&env, AdapterError::NothingQueued);
        };
        s.remove(&DataKey::QueuedGuardian);
        extend_instance(&env);
        GuardianCancelled {
            guardian: queued.address,
        }
        .publish(&env);
    }

    // ---------------------------------------------------------------------
    // NAV oracle (D17)
    // ---------------------------------------------------------------------

    /// Queue a new NAV oracle, or its removal (`None`). On apply it must have
    /// at most 18 decimals and a base of `Other(USD)` or the source's base.
    pub fn queue_nav_oracle(env: Env, nav_oracle: Option<Address>) {
        Self::admin(env.clone()).require_auth();
        let eta = env.ledger().timestamp() + CONFIG_DELAY_SECS;
        env.storage().instance().set(
            &DataKey::QueuedNavOracle,
            &QueuedNavOracle {
                address: nav_oracle.clone(),
                eta,
            },
        );
        extend_instance(&env);
        NavOracleQueued { nav_oracle, eta }.publish(&env);
    }

    /// Apply a queued NAV oracle once its `eta` has passed (anyone can call).
    /// A new feed must price every NAV-checked asset (`InvalidNavOracle`).
    pub fn apply_nav_oracle(env: Env) {
        let s = env.storage().instance();
        let Some(queued) = s.get::<_, QueuedNavOracle>(&DataKey::QueuedNavOracle) else {
            panic_with_error!(&env, AdapterError::NothingQueued);
        };
        check_eta(&env, queued.eta);
        let old_nav_oracle = Self::nav_oracle(env.clone());
        match &queued.address {
            Some(nav) => {
                if Some(nav) == s.get::<_, Address>(&DataKey::SourceOracle).as_ref() {
                    panic_with_error!(&env, AdapterError::InvalidNavOracle);
                }
                let nav_decimals = check_nav_oracle(&env, nav);
                // Every NAV-checked asset must have a positive NAV record in
                // the new feed that rescales to the adapter's decimals. A feed
                // that does not know the asset would make `read_nav` answer
                // `None`, and D17 and D19 would fail open without a word.
                let decimals = Self::decimals(env.clone());
                let next = SourceOracleClient::new(&env, nav);
                for asset in Self::assets(env.clone()).iter() {
                    let Some(config) = Self::asset_config(env.clone(), asset) else {
                        continue;
                    };
                    let Some(feed) = config.nav_asset.asset() else {
                        continue;
                    };
                    match next.try_lastprice(feed) {
                        Ok(Ok(Some(d)))
                            if d.price > 0
                                && matches!(rescale(d.price, nav_decimals, decimals), Some(p) if p > 0) =>
                            {}
                        _ => panic_with_error!(&env, AdapterError::InvalidNavOracle),
                    }
                }
                s.set(&DataKey::NavOracle, nav);
                s.set(&DataKey::NavDecimals, &nav_decimals);
            }
            None => {
                // Removing the NAV oracle under an asset that still has a NAV
                // check would turn D17 and D19 off without a word (fail open).
                // Switch those checks off first (`nav_off`, or a queued config).
                for asset in Self::assets(env.clone()).iter() {
                    if let Some(config) = Self::asset_config(env.clone(), asset) {
                        if config.nav_asset != NavAsset::Off {
                            panic_with_error!(&env, AdapterError::InvalidNavOracle);
                        }
                    }
                }
                s.remove(&DataKey::NavOracle);
                s.remove(&DataKey::NavDecimals);
            }
        }
        s.remove(&DataKey::QueuedNavOracle);
        extend_instance(&env);
        NavOracleSet {
            old_nav_oracle,
            nav_oracle: queued.address,
        }
        .publish(&env);
    }

    /// Drop a queued NAV oracle change. The admin or the guardian can.
    pub fn cancel_nav_oracle(env: Env, caller: Address) {
        require_admin_or_guardian(&env, &caller);
        let s = env.storage().instance();
        let Some(queued) = s.get::<_, QueuedNavOracle>(&DataKey::QueuedNavOracle) else {
            panic_with_error!(&env, AdapterError::NothingQueued);
        };
        s.remove(&DataKey::QueuedNavOracle);
        extend_instance(&env);
        NavOracleCancelled {
            nav_oracle: queued.address,
            by: caller,
        }
        .publish(&env);
    }

    /// Switch an asset's NAV check off at once (D17): the admin or the
    /// guardian (`caller`). Falls then pass at once again, exactly as without
    /// D17, so this can only remove the hold, never add one. The standby
    /// (D19) goes with it: a source outage is `None` again (D3). Turning it
    /// back on goes through `queue_asset_config`.
    pub fn nav_off(env: Env, caller: Address, asset: Asset) {
        require_admin_or_guardian(&env, &caller);
        let Some(mut config) = read_config(&env, &asset) else {
            panic_with_error!(&env, AdapterError::AssetNotConfigured);
        };
        if config.nav_asset == NavAsset::Off {
            panic_with_error!(&env, AdapterError::NoNavCheck);
        }
        config.nav_asset = NavAsset::Off;
        config.disagree_bps = 0;
        config.confirm_secs = 0;
        config.nav_max_age_secs = 0;
        config.fallback_secs = 0;
        write_config(&env, &asset, &config);
        extend_instance(&env);
        NavSwitchedOff { asset, by: caller }.publish(&env);
    }

    /// The fresh NAV the check would use for `asset` now, in the adapter's
    /// decimals, or `None` (no NAV check, no NAV oracle, no fresh positive NAV).
    pub fn nav_price(env: Env, asset: Asset) -> Option<PriceData> {
        let config = read_config(&env, &asset)?;
        let n = read_nav(&env, config.nav_asset.asset()?)?;
        let now = env.ledger().timestamp();
        if n.price <= 0 || n.timestamp > now || now - n.timestamp > config.nav_max_age_secs {
            return None;
        }
        Some(n)
    }

    pub fn nav_oracle(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::NavOracle)
    }

    pub fn queued_nav_oracle(env: Env) -> Option<QueuedNavOracle> {
        env.storage().instance().get(&DataKey::QueuedNavOracle)
    }

    // ---------------------------------------------------------------------
    // Ref updater (D13)
    // ---------------------------------------------------------------------

    /// Queue a new ref updater (the account allowed to call `set_ref_price`).
    pub fn queue_ref_updater(env: Env, ref_updater: Address) {
        Self::admin(env.clone()).require_auth();
        let eta = env.ledger().timestamp() + CONFIG_DELAY_SECS;
        env.storage().instance().set(
            &DataKey::QueuedRefUpdater,
            &QueuedAddress {
                address: ref_updater.clone(),
                eta,
            },
        );
        extend_instance(&env);
        RefUpdaterQueued { ref_updater, eta }.publish(&env);
    }

    /// Apply a queued ref updater once its `eta` has passed (anyone can call).
    pub fn apply_ref_updater(env: Env) {
        let queued = take_queued(&env, &DataKey::QueuedRefUpdater);
        let old_ref_updater = Self::ref_updater(env.clone());
        env.storage()
            .instance()
            .set(&DataKey::RefUpdater, &queued.address);
        extend_instance(&env);
        RefUpdaterSet {
            old_ref_updater,
            ref_updater: queued.address,
        }
        .publish(&env);
    }

    /// Drop a queued ref updater. The admin or the guardian can.
    pub fn cancel_ref_updater(env: Env, caller: Address) {
        require_admin_or_guardian(&env, &caller);
        let s = env.storage().instance();
        let Some(queued) = s.get::<_, QueuedAddress>(&DataKey::QueuedRefUpdater) else {
            panic_with_error!(&env, AdapterError::NothingQueued);
        };
        s.remove(&DataKey::QueuedRefUpdater);
        extend_instance(&env);
        RefUpdaterCancelled {
            ref_updater: queued.address,
            by: caller,
        }
        .publish(&env);
    }

    /// Revoke the separate ref updater at once (D16): the admin or the
    /// guardian (`caller`). The role falls back to the admin, and a queued
    /// ref updater change is dropped. Removing power needs no delay; a new
    /// updater comes only through `queue_ref_updater`.
    pub fn revoke_ref_updater(env: Env, caller: Address) {
        require_admin_or_guardian(&env, &caller);
        let s = env.storage().instance();
        let Some(old) = s.get::<_, Address>(&DataKey::RefUpdater) else {
            panic_with_error!(&env, AdapterError::NoRefUpdater);
        };
        s.remove(&DataKey::RefUpdater);
        s.remove(&DataKey::QueuedRefUpdater);
        extend_instance(&env);
        RefUpdaterRevoked {
            ref_updater: old,
            by: caller,
        }
        .publish(&env);
    }

    // ---------------------------------------------------------------------
    // Admin transfer (D6)
    // ---------------------------------------------------------------------

    /// Step 1 of the admin transfer (D6): the current admin proposes `new_admin`.
    /// Nothing changes until `new_admin` calls `accept_admin`, so a mistyped
    /// address cannot take over or brick the adapter. A new proposal replaces
    /// the pending one; proposing the current admin cancels a transfer. A
    /// proposal expires after `QUEUE_GRACE_SECS` (D16).
    pub fn set_admin(env: Env, new_admin: Address) {
        let admin = Self::admin(env.clone());
        admin.require_auth();
        let s = env.storage().instance();
        s.set(&DataKey::PendingAdmin, &new_admin);
        s.set(&DataKey::PendingAdminAt, &env.ledger().timestamp());
        extend_instance(&env);
        AdminProposed {
            admin,
            pending_admin: new_admin,
        }
        .publish(&env);
    }

    /// Step 2: the proposed admin accepts, proving it can sign. For a multisig
    /// account this needs signatures worth its medium threshold.
    pub fn accept_admin(env: Env) {
        let s = env.storage().instance();
        let Some(new_admin) = s.get::<_, Address>(&DataKey::PendingAdmin) else {
            panic_with_error!(&env, AdapterError::NoPendingAdmin);
        };
        new_admin.require_auth();
        if Some(new_admin.clone()) == s.get::<_, Address>(&DataKey::Guardian) {
            panic_with_error!(&env, AdapterError::SameAdminAndGuardian);
        }
        let proposed_at: u64 = s
            .get(&DataKey::PendingAdminAt)
            .unwrap_or(env.ledger().timestamp());
        if env.ledger().timestamp() > proposed_at.saturating_add(QUEUE_GRACE_SECS) {
            panic_with_error!(&env, AdapterError::QueuedChangeExpired);
        }
        let old_admin = Self::admin(env.clone());
        s.set(&DataKey::Admin, &new_admin);
        s.remove(&DataKey::PendingAdmin);
        s.remove(&DataKey::PendingAdminAt);
        // Whatever the old admin queued is dropped: a key that was taken over
        // must not leave a change that anyone can apply 7 days later. The new
        // admin queues again what it wants.
        s.remove(&DataKey::QueuedSource);
        s.remove(&DataKey::QueuedGuardian);
        s.remove(&DataKey::QueuedNavOracle);
        s.remove(&DataKey::QueuedRefUpdater);
        for asset in Self::assets(env.clone()).iter() {
            env.storage()
                .persistent()
                .remove(&DataKey::QueuedConfig(asset));
        }
        extend_instance(&env);
        AdminSet {
            old_admin,
            new_admin,
        }
        .publish(&env);
    }

    // ---------------------------------------------------------------------
    // Storage TTL
    // ---------------------------------------------------------------------

    /// The stored last good price of an asset (D15), as recorded by `poke`.
    pub fn last_good_price(env: Env, asset: Asset) -> Option<PriceData> {
        env.storage().persistent().get(&DataKey::LastGood(asset))
    }

    /// Record the current source price, clamped to the cap, as the last good
    /// price if it is fresh, at or below the hard band and newer than the
    /// stored one (D15, D16). Anyone can call it (a keeper): `lastprice` itself
    /// writes nothing, so the fallback is only as recent as the last poke.
    /// Returns what `lastprice` returns.
    pub fn poke(env: Env, asset: Asset) -> Option<PriceData> {
        let (out, source_record) = Self::read_checked(&env, &asset)?;
        if let (Some(config), Some(record)) = (read_config(&env, &asset), source_record) {
            if let Some(good) = storable(&config, &record, env.ledger().timestamp()) {
                remember_good(&env, &DataKey::LastGood(asset), &good);
            }
        }
        Some(out)
    }

    /// Extend the TTL of the instance and of every asset's entries. Anyone can
    /// call it (a keeper), so an adapter that Blend has not read for a month
    /// does not need its entries restored first.
    pub fn extend_ttl(env: Env) {
        let n = Self::assets(env.clone()).len();
        Self::extend_ttl_range(env, 0, n);
    }

    /// `extend_ttl` for the assets `start .. start + count` of `assets()`, so
    /// a long asset list can be extended in several transactions when one
    /// would touch too many entries. The instance is extended every time.
    pub fn extend_ttl_range(env: Env, start: u32, count: u32) {
        extend_instance(&env);
        let assets = Self::assets(env.clone());
        let end = start.saturating_add(count).min(assets.len());
        for i in start..end {
            let asset = assets.get_unchecked(i);
            for key in [
                DataKey::Config(asset.clone()),
                DataKey::QueuedConfig(asset.clone()),
                DataKey::RefStepAt(asset.clone()),
                DataKey::LastGood(asset),
            ] {
                if env.storage().persistent().has(&key) {
                    extend_persistent(&env, &key);
                }
            }
        }
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    pub fn admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }

    /// The admin proposed by `set_admin` and not yet accepted.
    pub fn pending_admin(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::PendingAdmin)
    }

    pub fn guardian(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Guardian).unwrap()
    }

    pub fn queued_guardian(env: Env) -> Option<QueuedAddress> {
        env.storage().instance().get(&DataKey::QueuedGuardian)
    }

    /// The account allowed to call `set_ref_price` (D13): the applied ref
    /// updater, or the current admin if none was ever applied.
    pub fn ref_updater(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::RefUpdater)
            .unwrap_or_else(|| Self::admin(env.clone()))
    }

    pub fn queued_ref_updater(env: Env) -> Option<QueuedAddress> {
        env.storage().instance().get(&DataKey::QueuedRefUpdater)
    }

    pub fn source_oracle(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::SourceOracle)
            .unwrap()
    }

    pub fn queued_source_oracle(env: Env) -> Option<QueuedAddress> {
        env.storage().instance().get(&DataKey::QueuedSource)
    }

    pub fn asset_config(env: Env, asset: Asset) -> Option<AssetConfig> {
        read_config(&env, &asset)
    }

    pub fn queued_asset_config(env: Env, asset: Asset) -> Option<QueuedConfig> {
        env.storage()
            .persistent()
            .get(&DataKey::QueuedConfig(asset))
    }

    /// Ledger time of the asset's last immediate `set_ref_price`, if any.
    pub fn ref_step_at(env: Env, asset: Asset) -> Option<u64> {
        env.storage().persistent().get(&DataKey::RefStepAt(asset))
    }
}

/// At most `MAX_WINDOW_RECORDS` records of a source answer (the newest come
/// first). A misbehaving source that returns more cannot make the loops over
/// the window cost more than the adapter budgeted for; the cost of receiving
/// the answer is the source's, and a failing call is already `None`.
fn bounded_records(records: Vec<PriceData>) -> Vec<PriceData> {
    if records.len() > MAX_WINDOW_RECORDS {
        records.slice(..MAX_WINDOW_RECORDS)
    } else {
        records
    }
}

fn source(env: &Env) -> SourceOracleClient<'_> {
    let address: Address = env
        .storage()
        .instance()
        .get(&DataKey::SourceOracle)
        .unwrap();
    SourceOracleClient::new(env, &address)
}

/// Check a NAV oracle (D17) and return its decimals.
fn check_nav_oracle(env: &Env, nav: &Address) -> u32 {
    let client = SourceOracleClient::new(env, nav);
    let nav_decimals = match client.try_decimals() {
        Ok(Ok(d)) if d <= 18 => d,
        _ => panic_with_error!(env, AdapterError::InvalidNavOracle),
    };
    let base = match client.try_base() {
        Ok(Ok(b)) => b,
        _ => panic_with_error!(env, AdapterError::InvalidNavOracle),
    };
    let usd = Asset::Other(Symbol::new(env, "USD"));
    if base != usd && base != source(env).base() {
        panic_with_error!(env, AdapterError::InvalidNavOracle);
    }
    nav_decimals
}

/// The NAV oracle's latest record of `nav_asset`, rescaled to the adapter's
/// decimals; `None` if there is no NAV oracle or it fails.
fn read_nav(env: &Env, nav_asset: &Asset) -> Option<PriceData> {
    let s = env.storage().instance();
    let nav: Address = s.get(&DataKey::NavOracle)?;
    let nav_decimals: u32 = s.get(&DataKey::NavDecimals)?;
    let decimals: u32 = s.get(&DataKey::Decimals)?;
    let d = match SourceOracleClient::new(env, &nav).try_lastprice(nav_asset) {
        Ok(Ok(Some(d))) => d,
        _ => return None,
    };
    Some(PriceData {
        price: rescale(d.price, nav_decimals, decimals)?,
        timestamp: d.timestamp,
    })
}

/// D19: the standby answer of `asset` with its event, or `None`.
fn standby(
    env: &Env,
    asset: &Asset,
    config: &AssetConfig,
    now: u64,
    stored: Option<PriceData>,
) -> Option<PriceData> {
    let feed = config.nav_asset.asset()?;
    if config.fallback_secs == 0 {
        return None;
    }
    let last_good = stored.as_ref().map(|s| s.price).unwrap_or(0);
    let (out, nav) = standby_price(config, stored, now, || read_nav(env, feed))?;
    PriceStandby {
        asset: asset.clone(),
        answered: out.price,
        last_good,
        nav,
        timestamp: out.timestamp,
    }
    .publish(env);
    Some(out)
}

/// The D17 fields that need the contract's state: a NAV check needs a NAV
/// oracle, and `confirm_secs` must fit in the records the adapter reads
/// (`MAX_WINDOW_RECORDS − 1` source resolutions).
fn nav_fields_fit(env: &Env, config: &AssetConfig) -> bool {
    if config.nav_asset == NavAsset::Off {
        return true;
    }
    if !env.storage().instance().has(&DataKey::NavOracle) {
        return false;
    }
    let resolution = match source(env).try_resolution() {
        Ok(Ok(r)) => r as u64,
        _ => return false,
    };
    config.confirm_secs <= (MAX_WINDOW_RECORDS as u64 - 1) * resolution
}

fn require_admin_or_guardian(env: &Env, caller: &Address) {
    let s = env.storage().instance();
    let admin: Address = s.get(&DataKey::Admin).unwrap();
    let guardian: Address = s.get(&DataKey::Guardian).unwrap();
    if *caller != admin && *caller != guardian {
        panic_with_error!(env, AdapterError::NotAuthorized);
    }
    caller.require_auth();
}

/// Panic unless `eta <= now <= eta + QUEUE_GRACE_SECS` (D10, D16).
fn check_eta(env: &Env, eta: u64) {
    let now = env.ledger().timestamp();
    if now < eta {
        panic_with_error!(env, AdapterError::TimelockNotExpired);
    }
    if now > eta.saturating_add(QUEUE_GRACE_SECS) {
        panic_with_error!(env, AdapterError::QueuedChangeExpired);
    }
}

/// Remove and return a queued address change that can be applied now.
fn take_queued(env: &Env, key: &DataKey) -> QueuedAddress {
    let s = env.storage().instance();
    let Some(queued) = s.get::<_, QueuedAddress>(key) else {
        panic_with_error!(env, AdapterError::NothingQueued);
    };
    check_eta(env, queued.eta);
    s.remove(key);
    queued
}

/// Store `data` as the asset's last good price unless a newer one is stored.
fn remember_good(env: &Env, key: &DataKey, data: &PriceData) {
    let s = env.storage().persistent();
    if s.get::<_, PriceData>(key)
        .is_some_and(|old| old.timestamp >= data.timestamp)
    {
        return;
    }
    s.set(key, data);
    extend_persistent(env, key);
}

fn read_config(env: &Env, asset: &Asset) -> Option<AssetConfig> {
    let key = DataKey::Config(asset.clone());
    let config = env.storage().persistent().get(&key)?;
    extend_persistent(env, &key);
    Some(config)
}

fn write_config(env: &Env, asset: &Asset, config: &AssetConfig) {
    let key = DataKey::Config(asset.clone());
    env.storage().persistent().set(&key, config);
    extend_persistent(env, &key);
}

fn extend_persistent(env: &Env, key: &DataKey) {
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn extend_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[cfg(test)]
mod test;
