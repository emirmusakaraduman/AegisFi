extern crate std;

use crate::{
    band_of, bound_price, cap_price, check_price, check_price_nav, fall_confirmed, nav_line,
    rescale, standby_price, AdapterError, AdminProposed, AdminSet, AegisAdapter,
    AegisAdapterClient, Asset, AssetConfig, AssetConfigCancelled, AssetConfigQueued,
    AssetConfigSet, Band, Checked, GuardianCancelled, GuardianQueued, GuardianSet, NavAsset,
    NavSwitchedOff, PriceAboveBand, PriceBelowBand, PriceCapped, PriceData, PriceMode,
    PriceStandby, PriceUnconfirmed, QueuedAddress, QueuedConfig, RefPriceSet, RefUpdaterCancelled,
    RefUpdaterQueued, RefUpdaterRevoked, RefUpdaterSet, SourceOracleQueued, SourceOracleSet,
    BLEND_MAX_PRICE_AGE_SECS, BPS, CONFIG_DELAY_SECS, MAX_ASSETS, MAX_REF_STEP_BPS,
    MAX_WINDOW_RECORDS, MIN_REF_INTERVAL_SECS, QUEUE_GRACE_SECS,
};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke},
    vec, Address, Env, Event, IntoVal, Symbol,
};

/// The real mock oracle, loaded from its wasm. Its `Asset` and `PriceData` are
/// separate Rust types with the same XDR, as with any external source oracle.
mod mock_oracle {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/mock_oracle.wasm");
}
use mock_oracle::Client as MockOracleClient;
const MOCK_WASM: &[u8] = mock_oracle::WASM;

/// Reflector Pulse uses 14 decimals on mainnet (docs/INTERFACES.md §14.2).
const DECIMALS: u32 = 14;
const ONE: i128 = 100_000_000_000_000; // 1.0 at 14 decimals
const NOW: u64 = 1_800_000_000;

/// 1.05 USD, the USTRY reference price in the YieldBlox replay.
const REF: i128 = 105 * ONE / 100;
/// ref × 1.02 = 1.071 USD.
const CAP: i128 = 1071 * ONE / 1000;
/// ref × 1.50 = 1.575 USD.
const BAND: i128 = 1575 * ONE / 1000;
const MAX_AGE: u64 = 900;
/// ref × 0.80 = 0.84 USD, the lower band edge of `guarded()`.
const FLOOR: i128 = 84 * ONE / 100;
const WINDOW: u64 = 3_600;
/// `min_ref_interval_secs` of the test configs: the 1-hour minimum (D13).
const REF_INTERVAL: u64 = MIN_REF_INTERVAL_SECS;

/// Window off (D1 behaviour): hard breaker above the band, pass-through below.
fn guarded() -> AssetConfig {
    AssetConfig {
        mode: PriceMode::Guarded,
        ref_price: REF,
        cap_bps: 200,
        hard_band_bps: 5_000,
        low_band_bps: 2_000,
        window_secs: 0,
        max_age_secs: MAX_AGE,
        max_ref_step_bps: 100,
        min_ref_interval_secs: REF_INTERVAL,
        nav_asset: NavAsset::Off,
        disagree_bps: 0,
        confirm_secs: 0,
        nav_max_age_secs: 0,
        fallback_secs: 0,
    }
}

/// `guarded()` with a one-hour confirmation window (D11).
fn windowed() -> AssetConfig {
    AssetConfig {
        window_secs: WINDOW,
        ..guarded()
    }
}

fn fixed_one() -> AssetConfig {
    AssetConfig {
        mode: PriceMode::Fixed,
        ref_price: ONE,
        cap_bps: 0,
        hard_band_bps: 0,
        low_band_bps: 0,
        window_secs: 0,
        max_age_secs: 0,
        max_ref_step_bps: 100,
        min_ref_interval_secs: REF_INTERVAL,
        nav_asset: NavAsset::Off,
        disagree_bps: 0,
        confirm_secs: 0,
        nav_max_age_secs: 0,
        fallback_secs: 0,
    }
}

fn no_history() -> Option<soroban_sdk::Vec<PriceData>> {
    None
}

fn no_stored() -> Option<PriceData> {
    None
}

fn pd(price: i128, timestamp: u64) -> PriceData {
    PriceData { price, timestamp }
}

struct Setup<'a> {
    env: Env,
    admin: Address,
    guardian: Address,
    mock: MockOracleClient<'a>,
    adapter: AegisAdapterClient<'a>,
    ustry: Asset,
    usdc: Asset,
}

impl Setup<'_> {
    /// Write a source price (the mock has its own, identical `Asset` type).
    fn source_price(&self, asset: &Asset, price: i128, timestamp: u64) {
        self.mock.set_price(&to_mock(asset), &price, &timestamp);
    }

    fn last(&self, asset: &Asset) -> Option<PriceData> {
        self.adapter.lastprice(asset)
    }
}

fn register_mock(env: &Env, admin: &Address, decimals: u32) -> Address {
    env.register(
        MOCK_WASM,
        (
            admin.clone(),
            mock_oracle::Asset::Other(symbol_short!("USD")),
            decimals,
            300u32,
        ),
    )
}

/// Time travel past the queue delay.
fn after_delay(env: &Env) {
    let t = env.ledger().timestamp();
    env.ledger().set_timestamp(t + CONFIG_DELAY_SECS);
}

fn to_mock(asset: &Asset) -> mock_oracle::Asset {
    match asset {
        Asset::Stellar(a) => mock_oracle::Asset::Stellar(a.clone()),
        Asset::Other(s) => mock_oracle::Asset::Other(s.clone()),
    }
}

/// Mock source (14 decimals) + adapter; USTRY guarded, USDC fixed at 1.0.
fn setup() -> Setup<'static> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let admin = Address::generate(&env);
    let guardian = Address::generate(&env);
    let mock_id = register_mock(&env, &admin, DECIMALS);
    let adapter_id = env.register(
        AegisAdapter,
        (
            admin.clone(),
            guardian.clone(),
            mock_id.clone(),
            None::<Address>,
        ),
    );
    let s = Setup {
        mock: MockOracleClient::new(&env, &mock_id),
        adapter: AegisAdapterClient::new(&env, &adapter_id),
        ustry: Asset::Stellar(Address::generate(&env)),
        usdc: Asset::Stellar(Address::generate(&env)),
        env,
        admin,
        guardian,
    };
    s.adapter.set_asset_config(&s.ustry, &guarded());
    s.adapter.set_asset_config(&s.usdc, &fixed_one());
    s
}

// -------------------------------------------------------------------------
// Construction and SEP-40 surface
// -------------------------------------------------------------------------

#[test]
fn constructor_takes_decimals_from_the_source() {
    let s = setup();
    assert_eq!(s.adapter.decimals(), DECIMALS);
    assert_eq!(s.adapter.admin(), s.admin);
    assert_eq!(s.adapter.source_oracle(), s.mock.address);
}

#[test]
fn base_and_resolution_come_from_the_source_and_assets_are_the_configured_ones() {
    let s = setup();
    assert_eq!(s.adapter.base(), Asset::Other(symbol_short!("USD")));
    assert_eq!(s.adapter.resolution(), 300);
    assert_eq!(
        s.adapter.assets(),
        vec![&s.env, s.ustry.clone(), s.usdc.clone()]
    );
    assert_eq!(s.adapter.asset_config(&s.ustry), Some(guarded()));
}

// -------------------------------------------------------------------------
// lastprice: the checks, in order
// -------------------------------------------------------------------------

#[test]
fn fresh_in_band_price_passes_through_unchanged() {
    let s = setup();
    s.source_price(&s.ustry, 1_06 * ONE / 100, NOW - 60);
    assert_eq!(s.last(&s.ustry), Some(pd(1_06 * ONE / 100, NOW - 60)));
}

#[test]
fn no_source_price_returns_none() {
    let s = setup();
    assert_eq!(s.last(&s.ustry), None);
}

#[test]
fn stale_price_returns_none() {
    let s = setup();
    s.source_price(&s.ustry, REF, NOW - MAX_AGE);
    assert_eq!(
        s.last(&s.ustry),
        Some(pd(REF, NOW - MAX_AGE)),
        "exactly max_age is still fresh"
    );
    s.env.ledger().set_timestamp(NOW + 1);
    assert_eq!(s.last(&s.ustry), None, "one second older than max_age");
}

#[test]
fn future_timestamp_returns_none() {
    let s = setup();
    s.source_price(&s.ustry, REF, NOW + 1);
    assert_eq!(s.last(&s.ustry), None);
}

#[test]
fn price_above_cap_is_clamped_to_the_cap_with_the_source_timestamp() {
    let s = setup();
    s.source_price(&s.ustry, 110 * ONE / 100, NOW - 5);
    assert_eq!(s.last(&s.ustry), Some(pd(CAP, NOW - 5)));
    // Exactly at the cap is not clamped (and is the same value).
    s.source_price(&s.ustry, CAP, NOW - 4);
    assert_eq!(s.last(&s.ustry), Some(pd(CAP, NOW - 4)));
}

#[test]
fn price_above_hard_band_returns_the_cap_not_none() {
    // D15: with the window off, a price above the hard band is answered with
    // the cap price and the source timestamp. Blend keeps a price.
    let s = setup();
    s.source_price(&s.ustry, BAND, NOW);
    assert_eq!(
        s.last(&s.ustry),
        Some(pd(CAP, NOW)),
        "at the band edge: capped"
    );
    s.source_price(&s.ustry, BAND + 1, NOW);
    assert_eq!(s.last(&s.ustry), Some(pd(CAP, NOW)));
    assert_eq!(
        s.env.events().all(),
        [PriceAboveBand {
            asset: s.ustry.clone(),
            price: BAND + 1,
            returned: CAP,
            ref_price: REF,
            timestamp: NOW,
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
}

#[test]
fn downward_moves_pass_through_with_no_lower_band() {
    // D1: no lower circuit breaker, no downward clamp. Liquidations must keep working.
    let s = setup();
    for price in [REF - 1, ONE / 2, ONE / 1_000_000, 1] {
        s.source_price(&s.ustry, price, NOW);
        assert_eq!(s.last(&s.ustry), Some(pd(price, NOW)));
    }
}

#[test]
fn zero_and_negative_prices_return_none() {
    let s = setup();
    s.source_price(&s.ustry, 0, NOW - 2);
    assert_eq!(s.last(&s.ustry), None);
    s.source_price(&s.ustry, -ONE, NOW - 1);
    assert_eq!(s.last(&s.ustry), None);
}

#[test]
fn overflowing_source_price_is_answered_with_the_cap() {
    // An absurd price is above every band: the cap, never more (D15).
    let s = setup();
    s.source_price(&s.ustry, i128::MAX, NOW);
    assert_eq!(s.last(&s.ustry), Some(pd(CAP, NOW)));
}

#[test]
fn unconfigured_asset_returns_none_even_if_the_source_has_a_price() {
    // D3
    let s = setup();
    let other = Asset::Stellar(Address::generate(&s.env));
    s.source_price(&other, ONE, NOW);
    assert_eq!(s.last(&other), None);
    assert_eq!(s.adapter.price(&other, &NOW), None);
    assert_eq!(s.adapter.prices(&other, &3), None);
}

#[test]
fn fixed_mode_ignores_the_source() {
    // D2: the debt asset. A manipulated source price for USDC has no effect.
    let s = setup();
    s.source_price(&s.usdc, ONE / 100, NOW - 10);
    assert_eq!(s.last(&s.usdc), Some(pd(ONE, NOW)));
    s.env.ledger().set_timestamp(NOW + 100_000);
    assert_eq!(
        s.last(&s.usdc),
        Some(pd(ONE, NOW + 100_000)),
        "always the current ledger time"
    );
}

#[test]
fn an_in_band_lastprice_emits_no_events() {
    let s = setup();
    s.source_price(&s.ustry, REF, NOW);
    s.last(&s.ustry);
    assert!(s.env.events().all().events().is_empty());
}

// -------------------------------------------------------------------------
// A failing source becomes None, never a trap inside the adapter
// -------------------------------------------------------------------------

mod bad_sources {
    use crate::{Asset, PriceData};
    use soroban_sdk::{contract, contractimpl, Env};

    #[contract]
    pub struct PanickingSource;

    #[contractimpl]
    impl PanickingSource {
        pub fn decimals(_e: Env) -> u32 {
            14
        }
        pub fn lastprice(_e: Env, _asset: Asset) -> Option<PriceData> {
            panic!("source failure")
        }
    }

    /// `lastprice` works, `prices` (the window's history) panics.
    #[contract]
    pub struct NoHistorySource;

    #[contractimpl]
    impl NoHistorySource {
        pub fn decimals(_e: Env) -> u32 {
            14
        }
        pub fn lastprice(e: Env, _asset: Asset) -> Option<PriceData> {
            e.storage().instance().get(&0u32)
        }
        pub fn set(e: Env, data: PriceData) {
            e.storage().instance().set(&0u32, &data);
        }
        pub fn prices(
            _e: Env,
            _asset: Asset,
            _records: u32,
        ) -> Option<soroban_sdk::Vec<PriceData>> {
            panic!("no history")
        }
    }

    #[contract]
    pub struct WrongTypeSource;

    #[contractimpl]
    impl WrongTypeSource {
        pub fn decimals(_e: Env) -> u32 {
            14
        }
        pub fn lastprice(_e: Env, _asset: Asset) -> u32 {
            7
        }
    }

    #[contract]
    pub struct TooManyDecimalsSource;

    #[contractimpl]
    impl TooManyDecimalsSource {
        pub fn decimals(_e: Env) -> u32 {
            19
        }
    }
}

fn adapter_over<'a>(env: &Env, source: &Address) -> (AegisAdapterClient<'a>, Asset) {
    adapter_over_with(env, source, &guarded())
}

fn adapter_over_with<'a>(
    env: &Env,
    source: &Address,
    config: &AssetConfig,
) -> (AegisAdapterClient<'a>, Asset) {
    let adapter = AegisAdapterClient::new(
        env,
        &env.register(
            AegisAdapter,
            (
                Address::generate(env),
                Address::generate(env),
                source.clone(),
                None::<Address>,
            ),
        ),
    );
    let asset = Asset::Stellar(Address::generate(env));
    adapter.set_asset_config(&asset, config);
    (adapter, asset)
}

#[test]
fn panicking_source_returns_none() {
    let env = Env::default();
    env.mock_all_auths();
    let (adapter, asset) = adapter_over(&env, &env.register(bad_sources::PanickingSource, ()));
    assert_eq!(adapter.lastprice(&asset), None);
}

#[test]
fn source_returning_the_wrong_type_returns_none() {
    let env = Env::default();
    env.mock_all_auths();
    let (adapter, asset) = adapter_over(&env, &env.register(bad_sources::WrongTypeSource, ()));
    assert_eq!(adapter.lastprice(&asset), None);
}

#[test]
#[should_panic(expected = "Error(Contract, #3)")] // AdapterError::InvalidSourceDecimals
fn source_with_more_than_18_decimals_is_rejected() {
    let env = Env::default();
    let source = env.register(bad_sources::TooManyDecimalsSource, ());
    env.register(
        AegisAdapter,
        (
            Address::generate(&env),
            Address::generate(&env),
            source,
            None::<Address>,
        ),
    );
}

// -------------------------------------------------------------------------
// YieldBlox replay and the B_max bound
// -------------------------------------------------------------------------

/// Blend v2's price load (pool/src/pool/pool.rs:119-131): `lastprice(..).unwrap_optimized()`,
/// then `InvalidPrice` if older than 24 h or <= 0. Returns `None` where Blend would revert.
fn blend_load_price(adapter: &AegisAdapterClient, asset: &Asset, now: u64) -> Option<i128> {
    let data = adapter.lastprice(asset)?;
    if data.timestamp + BLEND_MAX_PRICE_AGE_SECS < now || data.price <= 0 {
        return None;
    }
    Some(data.price)
}

/// Max USDC (7 decimals) borrowable against `collateral` (7 decimals): Blend's
/// health check with a single collateral and debt, `l_factor_debt` = 1.
fn max_borrow(
    collateral: i128,
    collateral_price: i128,
    c_factor_7: i128,
    debt_price: i128,
) -> i128 {
    let collateral_base = collateral * collateral_price / ONE * c_factor_7 / 10_000_000;
    collateral_base * ONE / debt_price
}

const SUPPLIED: i128 = 13_003 * 10_000_000; // 13,003 USTRY
const C_FACTOR: i128 = 8_000_000; // 0.80

#[test]
fn yieldblox_100x_without_adapter_borrows_about_one_million() {
    // The source price is manipulated to 100× the reference and read directly.
    let s = setup();
    s.source_price(&s.ustry, 100 * REF, NOW);
    let raw = s.mock.lastprice(&to_mock(&s.ustry)).unwrap().price;
    let borrow = max_borrow(SUPPLIED, raw, C_FACTOR, ONE);
    assert_eq!(borrow, 1_092_252 * 10_000_000); // 13,003 × 105 × 0.80
}

#[test]
fn yieldblox_100x_with_a_typical_band_is_answered_with_the_cap() {
    // hard_band 50 %: the 100× price is above the band, so the adapter answers
    // with the cap (D15). Borrowing is bounded by the cap, and liquidations of
    // other borrowers keep a price.
    let s = setup();
    s.source_price(&s.ustry, 100 * REF, NOW);
    s.source_price(&s.usdc, ONE / 100, NOW); // USDC pushed down too: no effect (fixed)
    let ustry_price = blend_load_price(&s.adapter, &s.ustry, NOW).unwrap();
    assert_eq!(ustry_price, CAP);
    assert_eq!(
        max_borrow(SUPPLIED, ustry_price, C_FACTOR, ONE),
        111_409_704_000
    );
}

#[test]
fn yieldblox_100x_inside_a_wide_band_is_capped_at_1_071() {
    // The brief's case: the band lets 100× through, the cap bounds it.
    let s = setup();
    let wide = AssetConfig {
        hard_band_bps: 1_000_000,
        ..guarded()
    }; // band edge = 101 × ref
    let ustry = Asset::Stellar(Address::generate(&s.env));
    s.adapter.set_asset_config(&ustry, &wide);
    s.source_price(&ustry, 100 * REF, NOW);
    s.source_price(&s.usdc, ONE / 100, NOW);

    let ustry_price = blend_load_price(&s.adapter, &ustry, NOW).unwrap();
    let usdc_price = blend_load_price(&s.adapter, &s.usdc, NOW).unwrap();
    assert_eq!(ustry_price, CAP);
    assert_eq!(usdc_price, ONE);
    // 13,003 × 1.071 × 0.80 = 11,140.9704 USDC (vs 1,092,252 without the adapter)
    assert_eq!(
        max_borrow(SUPPLIED, ustry_price, C_FACTOR, usdc_price),
        111_409_704_000
    );
}

#[test]
fn no_source_price_can_exceed_the_cap() {
    // Sweep source prices across 40 orders of magnitude and the i128 extremes.
    let s = setup();
    let cap = cap_price(&guarded()).unwrap();
    assert_eq!(cap, CAP);
    let mut prices = std::vec![i128::MIN, -1, 0, 1, i128::MAX, BAND, BAND + 1, CAP, CAP + 1];
    let mut p: i128 = 1;
    for _ in 0..38 {
        prices.push(p);
        prices.push(p * 3);
        p *= 10;
    }
    for price in prices {
        s.source_price(&s.ustry, price, NOW);
        if let Some(out) = s.last(&s.ustry) {
            assert!(
                out.price > 0 && out.price <= cap,
                "price {price} returned {}",
                out.price
            );
        }
    }
}

#[test]
fn check_price_bound_holds_for_many_pseudo_random_inputs() {
    // Pure-function property test over configs and prices (no contract calls).
    let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
    let mut next = || {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        x
    };
    let (mut passed, mut capped, mut none) = (0u32, 0u32, 0u32);
    for i in 0..20_000u32 {
        let cap_bps = (next() % 5_000) as u32;
        let config = AssetConfig {
            mode: PriceMode::Guarded,
            ref_price: (next() % 1_000_000_000_000_000) as i128 + 1,
            cap_bps,
            hard_band_bps: cap_bps + (next() % 50_000) as u32,
            low_band_bps: (next() % 10_001) as u32,
            window_secs: 0,
            max_age_secs: next() % 86_399 + 1,
            max_ref_step_bps: 0,
            min_ref_interval_secs: REF_INTERVAL,
            nav_asset: NavAsset::Off,
            disagree_bps: 0,
            confirm_secs: 0,
            nav_max_age_secs: 0,
            fallback_secs: 0,
        };
        // Mostly prices from -0.5x to 3x the reference, sometimes arbitrary i128 values.
        let price = if i % 10 == 0 {
            ((next() as i128) << 64 | next() as i128).wrapping_mul(if next() % 2 == 0 {
                1
            } else {
                -1
            })
        } else {
            config.ref_price * ((next() % 35_000) as i128 - 5_000) / 10_000
        };
        // Ages up to twice max_age, plus a few timestamps in the future.
        let ts = if i % 50 == 0 {
            NOW + 1 + next() % 100
        } else {
            NOW - next() % (2 * config.max_age_secs + 1)
        };
        let cap = cap_price(&config).unwrap();
        let fresh = ts <= NOW && NOW - ts <= config.max_age_secs;
        // D15: above the hard band is answered with the cap, never None.
        match check_price(&config, pd(price, ts), NOW, no_history, no_stored) {
            Some(out) => {
                assert!(
                    fresh && price > 0,
                    "Some exactly for fresh, positive prices"
                );
                assert!(out.price > 0 && out.price <= cap, "never above the cap");
                assert_eq!(
                    out.price,
                    price.min(cap),
                    "pass-through below the cap, cap above it"
                );
                assert_eq!(out.timestamp, ts, "source timestamp unchanged");
                if out.price == price {
                    passed += 1
                } else {
                    capped += 1
                }
            }
            None => {
                assert!(
                    !(fresh && price > 0),
                    "None only when stale or not positive (never for a pump, D15)"
                );
                none += 1;
            }
        }
    }
    // Every branch was exercised many times.
    assert!(
        passed > 1_000 && capped > 1_000 && none > 1_000,
        "{passed} passed, {capped} capped, {none} none"
    );
}

// -------------------------------------------------------------------------
// price / prices are bounded the same way
// -------------------------------------------------------------------------

#[test]
fn historical_prices_are_bounded_too() {
    let s = setup();
    s.source_price(&s.ustry, ONE, NOW - 600);
    s.source_price(&s.ustry, 110 * ONE / 100, NOW - 300);
    s.source_price(&s.ustry, 2 * ONE, NOW);
    assert_eq!(
        s.adapter.price(&s.ustry, &(NOW - 600)),
        Some(pd(ONE, NOW - 600))
    );
    assert_eq!(
        s.adapter.price(&s.ustry, &(NOW - 300)),
        Some(pd(CAP, NOW - 300))
    );
    assert_eq!(s.adapter.price(&s.ustry, &NOW), Some(pd(CAP, NOW)));
    // Newest first; the 2.0 record is above the band and is capped (D15).
    assert_eq!(
        s.adapter.prices(&s.ustry, &5),
        Some(vec![
            &s.env,
            pd(CAP, NOW),
            pd(CAP, NOW - 300),
            pd(ONE, NOW - 600)
        ])
    );
    assert_eq!(
        s.adapter.prices(&s.usdc, &5),
        Some(vec![&s.env, pd(ONE, NOW)])
    );
    assert_eq!(s.adapter.prices(&s.ustry, &0), None);
}

#[test]
fn bound_price_ignores_age() {
    let c = guarded();
    assert_eq!(bound_price(&c, pd(ONE, 0)), Some(pd(ONE, 0)));
    assert_eq!(
        check_price(&c, pd(ONE, 0), NOW, no_history, no_stored),
        None
    );
}

// -------------------------------------------------------------------------
// Admin
// -------------------------------------------------------------------------

#[test]
fn set_asset_config_requires_the_admin_and_emits_an_event() {
    let s = setup();
    let asset = Asset::Other(symbol_short!("BOND"));
    s.adapter.set_asset_config(&asset, &guarded());
    assert_eq!(s.env.auths()[0].0, s.admin);
    assert_eq!(
        s.env.events().all(),
        [AssetConfigSet {
            asset: asset.clone(),
            config: guarded()
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
    // A configured asset changes only through the queue (D10).
    assert_eq!(
        s.adapter.try_set_asset_config(
            &asset,
            &AssetConfig {
                cap_bps: 100,
                ..guarded()
            },
        ),
        Err(Ok(AdapterError::AssetAlreadyConfigured.into()))
    );
    assert_eq!(s.adapter.assets().len(), 3);
    assert_eq!(s.adapter.asset_config(&asset), Some(guarded()));
}

#[test]
fn admin_functions_fail_without_auth() {
    let env = Env::default();
    env.ledger().set_timestamp(NOW);
    let admin = Address::generate(&env);
    let mock = env.register(
        MOCK_WASM,
        (
            admin.clone(),
            mock_oracle::Asset::Other(symbol_short!("USD")),
            DECIMALS,
            300u32,
        ),
    );
    let guardian = Address::generate(&env);
    let adapter = AegisAdapterClient::new(
        &env,
        &env.register(
            AegisAdapter,
            (admin.clone(), guardian.clone(), mock, None::<Address>),
        ),
    );
    let asset = Asset::Other(symbol_short!("X"));
    let other = Address::generate(&env);
    assert!(adapter.try_set_asset_config(&asset, &guarded()).is_err());
    assert!(adapter.try_queue_asset_config(&asset, &guarded()).is_err());
    assert!(adapter.try_cancel_asset_config(&admin, &asset).is_err());
    assert!(adapter.try_cancel_asset_config(&guardian, &asset).is_err());
    assert!(adapter.try_set_ref_price(&asset, &ONE).is_err());
    assert!(adapter.try_queue_source_oracle(&other).is_err());
    assert!(adapter.try_cancel_source_oracle(&guardian).is_err());
    assert!(adapter.try_queue_guardian(&other).is_err());
    assert!(adapter.try_cancel_guardian().is_err());
    assert!(adapter.try_set_admin(&other).is_err());
}

#[test]
fn invalid_configs_are_rejected() {
    let s = setup();
    let a = Asset::Other(symbol_short!("X"));
    let invalid = [
        AssetConfig {
            ref_price: 0,
            ..guarded()
        },
        AssetConfig {
            ref_price: -1,
            ..guarded()
        },
        AssetConfig {
            cap_bps: 5_001,
            ..guarded()
        },
        AssetConfig {
            max_age_secs: 0,
            ..guarded()
        },
        AssetConfig {
            max_age_secs: BLEND_MAX_PRICE_AGE_SECS,
            ..guarded()
        },
        AssetConfig {
            ref_price: i128::MAX,
            ..guarded()
        },
        AssetConfig {
            cap_bps: 1,
            ..fixed_one()
        },
        AssetConfig {
            max_age_secs: 60,
            ..fixed_one()
        },
        AssetConfig {
            ref_price: 0,
            ..fixed_one()
        },
        AssetConfig {
            low_band_bps: 10_001,
            ..guarded()
        },
        AssetConfig {
            window_secs: BLEND_MAX_PRICE_AGE_SECS,
            ..guarded()
        },
        AssetConfig {
            max_ref_step_bps: MAX_REF_STEP_BPS + 1,
            ..guarded()
        },
        AssetConfig {
            low_band_bps: 1,
            ..fixed_one()
        },
        AssetConfig {
            window_secs: 1,
            ..fixed_one()
        },
        AssetConfig {
            max_ref_step_bps: MAX_REF_STEP_BPS + 1,
            ..fixed_one()
        },
        AssetConfig {
            min_ref_interval_secs: MIN_REF_INTERVAL_SECS - 1,
            ..guarded()
        },
        AssetConfig {
            min_ref_interval_secs: 0,
            ..fixed_one()
        },
    ];
    for config in invalid {
        assert_eq!(
            s.adapter.try_set_asset_config(&a, &config),
            Err(Ok(AdapterError::InvalidConfig.into())),
            "{config:?}"
        );
    }
    let edge = AssetConfig {
        cap_bps: 5_000,
        low_band_bps: 10_000,
        window_secs: BLEND_MAX_PRICE_AGE_SECS - 1,
        max_age_secs: BLEND_MAX_PRICE_AGE_SECS - 1,
        max_ref_step_bps: MAX_REF_STEP_BPS,
        ..guarded()
    };
    s.adapter.set_asset_config(&a, &edge);
    assert_eq!(s.adapter.asset_config(&a), Some(edge));
}

#[test]
fn set_ref_price_moves_the_cap() {
    let s = setup();
    let new_ref = REF - REF / 100; // −1 %, the step limit of guarded()
    s.adapter.set_ref_price(&s.ustry, &new_ref);
    assert_eq!(
        s.env.events().all(),
        [RefPriceSet {
            asset: s.ustry.clone(),
            old_ref_price: REF,
            ref_price: new_ref
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
    assert_eq!(s.adapter.ref_step_at(&s.ustry), Some(NOW));
    s.source_price(&s.ustry, 110 * ONE / 100, NOW);
    assert_eq!(s.last(&s.ustry), Some(pd(new_ref * 10_200 / 10_000, NOW)));
}

#[test]
fn set_ref_price_needs_a_config_and_a_positive_price() {
    let s = setup();
    assert_eq!(
        s.adapter
            .try_set_ref_price(&Asset::Other(symbol_short!("X")), &ONE),
        Err(Ok(AdapterError::AssetNotConfigured.into()))
    );
    assert_eq!(
        s.adapter.try_set_ref_price(&s.ustry, &0),
        Err(Ok(AdapterError::InvalidConfig.into()))
    );
    assert_eq!(s.adapter.asset_config(&s.ustry), Some(guarded()));
}

#[test]
fn admin_transfer_takes_two_steps() {
    let s = setup();
    let new_admin = Address::generate(&s.env);
    s.adapter.set_admin(&new_admin);
    assert_eq!(s.env.auths()[0].0, s.admin);
    assert_eq!(
        s.env.events().all(),
        [AdminProposed {
            admin: s.admin.clone(),
            pending_admin: new_admin.clone()
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
    // Proposed, not yet admin.
    assert_eq!(s.adapter.admin(), s.admin);
    assert_eq!(s.adapter.pending_admin(), Some(new_admin.clone()));

    s.adapter.accept_admin();
    assert_eq!(s.env.auths()[0].0, new_admin);
    assert_eq!(
        s.env.events().all(),
        [AdminSet {
            old_admin: s.admin.clone(),
            new_admin: new_admin.clone()
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
    assert_eq!(s.adapter.admin(), new_admin);
    assert_eq!(s.adapter.pending_admin(), None);
    s.adapter.set_ref_price(&s.ustry, &(REF + 1));
    assert_eq!(s.env.auths()[0].0, new_admin);
    // Nothing left to accept.
    assert_eq!(
        s.adapter.try_accept_admin(),
        Err(Ok(AdapterError::NoPendingAdmin.into()))
    );
}

#[test]
fn only_the_proposed_admin_can_accept() {
    let s = setup();
    let proposed = Address::generate(&s.env);
    s.adapter.set_admin(&proposed);
    let id = s.adapter.address.clone();
    // The current admin's signature is not enough, nor is anyone else's.
    for signer in [s.admin.clone(), Address::generate(&s.env)] {
        s.env.mock_auths(&[MockAuth {
            address: &signer,
            invoke: &MockAuthInvoke {
                contract: &id,
                fn_name: "accept_admin",
                args: ().into_val(&s.env),
                sub_invokes: &[],
            },
        }]);
        assert!(s.adapter.try_accept_admin().is_err());
    }
    assert_eq!(s.adapter.admin(), s.admin);
    assert_eq!(s.adapter.pending_admin(), Some(proposed));
}

#[test]
fn a_new_proposal_replaces_the_pending_one() {
    let s = setup();
    let typo = Address::generate(&s.env);
    let intended = Address::generate(&s.env);
    s.adapter.set_admin(&typo);
    // The current admin keeps full control while a transfer is pending.
    s.adapter.set_ref_price(&s.ustry, &(REF + 1));
    assert_eq!(s.env.auths()[0].0, s.admin);
    s.adapter.set_admin(&intended);
    assert_eq!(s.adapter.pending_admin(), Some(intended.clone()));
    s.adapter.accept_admin();
    assert_eq!(s.env.auths()[0].0, intended);
    assert_eq!(s.adapter.admin(), intended);
}

// -------------------------------------------------------------------------
// Audit additions (2026-12-04)
// -------------------------------------------------------------------------

#[test]
fn another_signer_cannot_act_as_admin() {
    let s = setup();
    let attacker = Address::generate(&s.env);
    let id = s.adapter.address.clone();
    let mallory = Address::generate(&s.env);
    // Only the attacker's signature is available, for exactly these calls.
    s.env.mock_auths(&[
        MockAuth {
            address: &attacker,
            invoke: &MockAuthInvoke {
                contract: &id,
                fn_name: "set_ref_price",
                args: (s.ustry.clone(), 100 * ONE).into_val(&s.env),
                sub_invokes: &[],
            },
        },
        MockAuth {
            address: &attacker,
            invoke: &MockAuthInvoke {
                contract: &id,
                fn_name: "set_admin",
                args: (mallory.clone(),).into_val(&s.env),
                sub_invokes: &[],
            },
        },
        MockAuth {
            address: &attacker,
            invoke: &MockAuthInvoke {
                contract: &id,
                fn_name: "set_asset_config",
                args: (s.ustry.clone(), fixed_one()).into_val(&s.env),
                sub_invokes: &[],
            },
        },
        MockAuth {
            address: &attacker,
            invoke: &MockAuthInvoke {
                contract: &id,
                fn_name: "queue_asset_config",
                args: (s.ustry.clone(), fixed_one()).into_val(&s.env),
                sub_invokes: &[],
            },
        },
        MockAuth {
            address: &attacker,
            invoke: &MockAuthInvoke {
                contract: &id,
                fn_name: "cancel_asset_config",
                args: (attacker.clone(), s.ustry.clone()).into_val(&s.env),
                sub_invokes: &[],
            },
        },
    ]);
    assert!(s.adapter.try_set_ref_price(&s.ustry, &(100 * ONE)).is_err());
    assert!(s.adapter.try_set_admin(&mallory).is_err());
    assert_eq!(s.adapter.pending_admin(), None);
    assert!(s
        .adapter
        .try_set_asset_config(&s.ustry, &fixed_one())
        .is_err());
    assert!(s
        .adapter
        .try_queue_asset_config(&s.ustry, &fixed_one())
        .is_err());
    assert_eq!(
        s.adapter.try_cancel_asset_config(&attacker, &s.ustry),
        Err(Ok(AdapterError::NotAuthorized.into()))
    );
    assert_eq!(s.adapter.queued_asset_config(&s.ustry), None);
    assert_eq!(s.adapter.admin(), s.admin);
    assert_eq!(s.adapter.asset_config(&s.ustry), Some(guarded()));
}

#[test]
fn set_ref_price_rejects_negative_and_overflowing_prices() {
    let s = setup();
    for bad in [-1, i128::MIN, i128::MAX, i128::MAX / BPS_I128] {
        assert_eq!(
            s.adapter.try_set_ref_price(&s.ustry, &bad),
            Err(Ok(AdapterError::InvalidConfig.into())),
            "{bad}"
        );
    }
    assert_eq!(s.adapter.asset_config(&s.ustry), Some(guarded()));
    // The largest ref whose band limit still fits is accepted, and pricing stays checked.
    let largest = i128::MAX / (BPS_I128 + 5_000);
    let big = Asset::Stellar(Address::generate(&s.env));
    s.adapter.set_asset_config(
        &big,
        &AssetConfig {
            ref_price: largest,
            ..guarded()
        },
    );
    s.source_price(&big, largest, NOW);
    assert_eq!(s.adapter.poke(&big), Some(pd(largest, NOW)));
    // A price whose `× BPS` overflows is above any band: the stored last
    // good price (the read above), never more than the cap (D15).
    s.source_price(&big, i128::MAX / BPS_I128 + 1, NOW);
    assert_eq!(s.last(&big), Some(pd(largest, NOW)));
}

const BPS_I128: i128 = crate::BPS;

#[test]
fn a_fixed_ref_changes_only_through_the_queue_and_stays_fixed() {
    // D16: an immediate move of the debt asset's ref would value all debt at
    // any price (USDC at 1e-14 lets anyone borrow the whole pool).
    let s = setup();
    for bad in [1, ONE - ONE / 100, ONE + 1] {
        assert_eq!(
            s.adapter.try_set_ref_price(&s.usdc, &bad),
            Err(Ok(AdapterError::FixedRefLocked.into()))
        );
    }
    assert_eq!(s.adapter.asset_config(&s.usdc), Some(fixed_one()));
    let moved = AssetConfig {
        ref_price: ONE - ONE / 100,
        ..fixed_one()
    };
    s.adapter.queue_asset_config(&s.usdc, &moved);
    after_delay(&s.env);
    s.adapter.apply_asset_config(&s.usdc);
    let now = s.env.ledger().timestamp();
    s.source_price(&s.usdc, 7 * ONE, now);
    assert_eq!(s.last(&s.usdc), Some(pd(ONE - ONE / 100, now)));
}

#[test]
fn historical_reads_of_a_fixed_asset() {
    let s = setup();
    assert_eq!(
        s.adapter.price(&s.usdc, &(NOW - 60)),
        Some(pd(ONE, NOW - 60))
    );
    assert_eq!(s.adapter.price(&s.usdc, &(NOW + 1)), None);
}

#[test]
fn future_records_are_never_returned_by_historical_reads() {
    let s = setup();
    s.source_price(&s.ustry, ONE, NOW - 60);
    s.source_price(&s.ustry, ONE + 1, NOW + 3_600);
    assert_eq!(s.adapter.price(&s.ustry, &(NOW + 3_600)), None);
    assert_eq!(
        s.adapter.prices(&s.ustry, &5),
        Some(vec![&s.env, pd(ONE, NOW - 60)])
    );
    // Once the ledger reaches it, the record is an ordinary one.
    s.env.ledger().set_timestamp(NOW + 3_600);
    assert_eq!(
        s.adapter.price(&s.ustry, &(NOW + 3_600)),
        Some(pd(ONE + 1, NOW + 3_600))
    );
}

#[test]
fn historical_reads_of_a_failing_source_return_none() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let (adapter, asset) = adapter_over(&env, &env.register(bad_sources::PanickingSource, ()));
    assert_eq!(adapter.price(&asset, &NOW), None);
    assert_eq!(adapter.prices(&asset, &3), None);
}

#[test]
fn prices_with_no_source_records_is_none_and_pumped_records_are_capped() {
    let s = setup();
    assert_eq!(s.adapter.prices(&s.ustry, &5), None);
    s.source_price(&s.ustry, 10 * ONE, NOW);
    assert_eq!(
        s.adapter.prices(&s.ustry, &5),
        Some(vec![&s.env, pd(CAP, NOW)])
    );
    assert_eq!(s.adapter.prices(&s.usdc, &0), None);
}

#[test]
fn the_asset_list_is_capped() {
    let s = setup();
    for i in s.adapter.assets().len()..MAX_ASSETS {
        let asset = Asset::Other(Symbol::new(&s.env, &std::format!("A{i}")));
        s.adapter.set_asset_config(&asset, &guarded());
    }
    assert_eq!(s.adapter.assets().len(), MAX_ASSETS);
    assert_eq!(
        s.adapter
            .try_set_asset_config(&Asset::Other(symbol_short!("ONEMORE")), &guarded()),
        Err(Ok(AdapterError::TooManyAssets.into()))
    );
    // Changing a listed asset's config still works at the limit.
    s.adapter.queue_asset_config(
        &s.ustry,
        &AssetConfig {
            cap_bps: 100,
            ..guarded()
        },
    );
    after_delay(&s.env);
    s.adapter.apply_asset_config(&s.ustry);
    assert_eq!(s.adapter.asset_config(&s.ustry).unwrap().cap_bps, 100);
}

// -------------------------------------------------------------------------
// D10: queued changes, ref steps, guardian, pause, source change, TTL
// -------------------------------------------------------------------------

fn tighter() -> AssetConfig {
    AssetConfig {
        cap_bps: 100,
        hard_band_bps: 2_000,
        ..guarded()
    }
}

#[test]
fn config_changes_wait_for_the_delay() {
    let s = setup();
    s.adapter.queue_asset_config(&s.ustry, &tighter());
    let eta = NOW + CONFIG_DELAY_SECS;
    assert_eq!(
        s.env.events().all(),
        [AssetConfigQueued {
            asset: s.ustry.clone(),
            config: tighter(),
            eta
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
    assert_eq!(
        s.adapter.queued_asset_config(&s.ustry),
        Some(QueuedConfig {
            config: tighter(),
            eta,
            base_ref_price: REF,
        })
    );
    // Nothing changes until the eta, and nobody can apply it early.
    assert_eq!(s.adapter.asset_config(&s.ustry), Some(guarded()));
    s.env.ledger().set_timestamp(eta - 1);
    assert_eq!(
        s.adapter.try_apply_asset_config(&s.ustry),
        Err(Ok(AdapterError::TimelockNotExpired.into()))
    );
    s.env.ledger().set_timestamp(eta);
    // Anyone can apply it: no auth is needed.
    s.env.set_auths(&[]);
    s.adapter.apply_asset_config(&s.ustry);
    assert!(s.env.auths().is_empty());
    assert_eq!(
        s.env.events().all(),
        [AssetConfigSet {
            asset: s.ustry.clone(),
            config: tighter()
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
    assert_eq!(s.adapter.asset_config(&s.ustry), Some(tighter()));
    assert_eq!(s.adapter.queued_asset_config(&s.ustry), None);
    assert_eq!(
        s.adapter.try_apply_asset_config(&s.ustry),
        Err(Ok(AdapterError::NothingQueued.into()))
    );
}

#[test]
fn the_queue_needs_a_configured_asset_and_a_valid_config() {
    let s = setup();
    assert_eq!(
        s.adapter
            .try_queue_asset_config(&Asset::Other(symbol_short!("X")), &guarded()),
        Err(Ok(AdapterError::AssetNotConfigured.into()))
    );
    assert_eq!(
        s.adapter.try_queue_asset_config(
            &s.ustry,
            &AssetConfig {
                cap_bps: 9_000,
                ..guarded()
            }
        ),
        Err(Ok(AdapterError::InvalidConfig.into()))
    );
    assert_eq!(
        s.adapter.try_apply_asset_config(&s.ustry),
        Err(Ok(AdapterError::NothingQueued.into()))
    );
}

#[test]
fn switching_the_rwa_to_fixed_mode_takes_the_full_delay() {
    // The audit's attack: a Guarded RWA switched to Fixed at an inflated ref.
    let s = setup();
    let attack = AssetConfig {
        ref_price: 100 * REF,
        ..fixed_one()
    };
    s.adapter.queue_asset_config(&s.ustry, &attack);
    s.source_price(&s.ustry, REF, NOW);
    assert_eq!(s.last(&s.ustry), Some(pd(REF, NOW)), "still guarded");
    s.env.ledger().set_timestamp(NOW + CONFIG_DELAY_SECS - 1);
    assert!(s.adapter.try_apply_asset_config(&s.ustry).is_err());
    // The guardian sees the queued event and cancels it.
    s.adapter.cancel_asset_config(&s.guardian, &s.ustry);
    assert_eq!(s.env.auths()[0].0, s.guardian);
    assert_eq!(
        s.env.events().all(),
        [AssetConfigCancelled {
            asset: s.ustry.clone(),
            by: s.guardian.clone()
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
    after_delay(&s.env);
    assert_eq!(
        s.adapter.try_apply_asset_config(&s.ustry),
        Err(Ok(AdapterError::NothingQueued.into()))
    );
    assert_eq!(s.adapter.asset_config(&s.ustry), Some(guarded()));
}

#[test]
fn the_admin_can_cancel_and_a_new_queue_restarts_the_delay() {
    let s = setup();
    s.adapter.queue_asset_config(&s.ustry, &tighter());
    s.env.ledger().set_timestamp(NOW + 100);
    let other = AssetConfig {
        cap_bps: 150,
        ..guarded()
    };
    s.adapter.queue_asset_config(&s.ustry, &other);
    assert_eq!(
        s.adapter.queued_asset_config(&s.ustry).unwrap().eta,
        NOW + 100 + CONFIG_DELAY_SECS
    );
    s.adapter.cancel_asset_config(&s.admin, &s.ustry);
    assert_eq!(s.adapter.queued_asset_config(&s.ustry), None);
    assert_eq!(
        s.adapter.try_cancel_asset_config(&s.admin, &s.ustry),
        Err(Ok(AdapterError::NothingQueued.into()))
    );
    let stranger = Address::generate(&s.env);
    s.adapter.queue_asset_config(&s.ustry, &other);
    assert_eq!(
        s.adapter.try_cancel_asset_config(&stranger, &s.ustry),
        Err(Ok(AdapterError::NotAuthorized.into()))
    );
}

#[test]
fn ref_steps_are_bounded_in_size_and_rate() {
    let s = setup();
    let step = REF / 100; // 1 % = max_ref_step_bps of guarded()
    assert_eq!(
        s.adapter.try_set_ref_price(&s.ustry, &(REF + step + 1)),
        Err(Ok(AdapterError::RefStepTooLarge.into()))
    );
    s.adapter.set_ref_price(&s.ustry, &(REF + step));
    // A second step within min_ref_interval_secs is refused, even a tiny one.
    s.env.ledger().set_timestamp(NOW + REF_INTERVAL - 1);
    assert_eq!(
        s.adapter.try_set_ref_price(&s.ustry, &(REF + step + 1)),
        Err(Ok(AdapterError::RefStepTooSoon.into()))
    );
    s.env.ledger().set_timestamp(NOW + REF_INTERVAL);
    let r1 = REF + step;
    s.adapter.set_ref_price(&s.ustry, &(r1 + r1 / 100));
    assert_eq!(
        s.adapter.asset_config(&s.ustry).unwrap().ref_price,
        r1 + r1 / 100
    );
    // Seven hourly steps move the ref by about 7 %: each step is bounded, and
    // the risk engine sizes max_ref_step_bps for an hourly cadence.
    let mut r = r1 + r1 / 100;
    for hour in 2..=7u64 {
        s.env.ledger().set_timestamp(NOW + hour * REF_INTERVAL);
        r += r / 100;
        s.adapter.set_ref_price(&s.ustry, &r);
    }
    assert!(r < REF * 1_085 / 1_000, "{r}");
}

#[test]
fn a_zero_step_limit_allows_no_immediate_ref_change() {
    let s = setup();
    let locked = Asset::Other(symbol_short!("LOCKED"));
    s.adapter.set_asset_config(
        &locked,
        &AssetConfig {
            max_ref_step_bps: 0,
            ..guarded()
        },
    );
    assert_eq!(
        s.adapter.try_set_ref_price(&locked, &(REF + 1)),
        Err(Ok(AdapterError::RefStepTooLarge.into()))
    );
    // With no fresh source price a fall is a step too (D16): locked as well.
    assert_eq!(
        s.adapter.try_set_ref_price(&locked, &(REF / 2)),
        Err(Ok(AdapterError::RefStepTooLarge.into()))
    );
    // A fall that follows the fresh source price is never locked (D14, D16).
    s.source_price(&locked, REF / 2, NOW);
    s.adapter.set_ref_price(&locked, &(REF / 2));
    assert_eq!(s.adapter.asset_config(&locked).unwrap().ref_price, REF / 2);
}

// -------------------------------------------------------------------------
// Asymmetric price rule (D14)
// -------------------------------------------------------------------------

#[test]
fn a_25_percent_crash_passes_at_once_and_is_reported() {
    // A real one-day fall of 25 %: lastprice returns it unchanged at once, with
    // the window on or off, so Blend can liquidate; the monitor gets an event.
    let s = setup();
    let crash = REF * 3 / 4;
    s.source_price(&s.ustry, crash, NOW);
    assert_eq!(s.last(&s.ustry), Some(pd(crash, NOW)));
    assert_eq!(
        s.env.events().all(),
        [PriceBelowBand {
            asset: s.ustry.clone(),
            price: crash,
            ref_price: REF,
            timestamp: NOW
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
    // With the confirmation window on, the last in-band record is not used.
    let asset = windowed_asset(&s, &[(REF, NOW - 300), (crash, NOW)]);
    assert_eq!(s.last(&asset), Some(pd(crash, NOW)));
    // A fall that stays inside the lower band emits nothing.
    s.source_price(&s.ustry, REF * 95 / 100, NOW);
    assert_eq!(s.last(&s.ustry), Some(pd(REF * 95 / 100, NOW)));
    assert!(s.env.events().all().events().is_empty());
}

#[test]
fn the_upper_side_caps_and_never_goes_silent() {
    let s = setup();
    s.source_price(&s.ustry, 11 * ONE / 10, NOW);
    assert_eq!(s.last(&s.ustry), Some(pd(CAP, NOW)));
    assert_eq!(
        s.env.events().all().events().len(),
        1,
        "under the band, over the cap: price_capped (D16)"
    );
    s.source_price(&s.ustry, 100 * REF, NOW);
    assert_eq!(s.last(&s.ustry), Some(pd(CAP, NOW)));
    assert_eq!(s.env.events().all().events().len(), 1, "price_above_band");
}

#[test]
fn ref_price_falls_25_percent_at_once_but_cannot_rise_25_percent() {
    let s = setup();
    // An upward step first, so the interval is running.
    s.adapter.set_ref_price(&s.ustry, &(REF + REF / 100));
    s.env.ledger().set_timestamp(NOW + 1);
    // With no fresh source price a 25 % fall is a step: refused (D16).
    let down = REF * 3 / 4;
    assert_eq!(
        s.adapter.try_set_ref_price(&s.ustry, &down),
        Err(Ok(AdapterError::RefStepTooLarge.into()))
    );
    // The market has fallen 25 %: down 25 % in one call, one second after
    // the last step, with no size or time limit (D14).
    s.source_price(&s.ustry, down, NOW + 1);
    s.adapter.set_ref_price(&s.ustry, &down);
    assert_eq!(s.adapter.asset_config(&s.ustry).unwrap().ref_price, down);
    // Up 25 % is refused at any time.
    s.env.ledger().set_timestamp(NOW + 10 * REF_INTERVAL);
    assert_eq!(
        s.adapter.try_set_ref_price(&s.ustry, &(down + down / 4)),
        Err(Ok(AdapterError::RefStepTooLarge.into()))
    );
    // A fall restarts the interval for rises.
    s.adapter.set_ref_price(&s.ustry, &(down - 1));
    assert_eq!(
        s.adapter.try_set_ref_price(&s.ustry, &down),
        Err(Ok(AdapterError::RefStepTooSoon.into()))
    );
    s.env.ledger().set_timestamp(NOW + 11 * REF_INTERVAL);
    s.adapter.set_ref_price(&s.ustry, &down);
}

// -------------------------------------------------------------------------
// Ref updater and ref steps (D13)
// -------------------------------------------------------------------------

#[test]
fn a_step_within_the_limit_applies_at_once_without_the_queue() {
    let s = setup();
    let new_ref = REF + REF / 200; // +0.5 %, within guarded()'s 1 %
    s.adapter.set_ref_price(&s.ustry, &new_ref);
    // The signature asked for is the ref updater's (the admin until changed).
    assert_eq!(s.env.auths()[0].0, s.admin);
    assert_eq!(s.adapter.ref_updater(), s.admin);
    // Applied immediately: no queued config, the cap moves with it.
    assert_eq!(s.adapter.queued_asset_config(&s.ustry), None);
    assert_eq!(s.adapter.asset_config(&s.ustry).unwrap().ref_price, new_ref);
    assert_eq!(s.adapter.ref_step_at(&s.ustry), Some(NOW));
}

#[test]
fn the_step_interval_is_per_asset_and_at_least_an_hour() {
    let s = setup();
    let slow = Asset::Other(symbol_short!("SLOW"));
    s.adapter.set_asset_config(
        &slow,
        &AssetConfig {
            min_ref_interval_secs: 2 * MIN_REF_INTERVAL_SECS,
            ..guarded()
        },
    );
    s.adapter.set_ref_price(&slow, &(REF + 1));
    s.env.ledger().set_timestamp(NOW + MIN_REF_INTERVAL_SECS);
    assert_eq!(
        s.adapter.try_set_ref_price(&slow, &(REF + 2)),
        Err(Ok(AdapterError::RefStepTooSoon.into()))
    );
    // The guarded() asset with the 1-hour interval can step again already.
    s.adapter.set_ref_price(&s.ustry, &(REF + 1));
    s.env
        .ledger()
        .set_timestamp(NOW + 2 * MIN_REF_INTERVAL_SECS);
    s.adapter.set_ref_price(&slow, &(REF + 2));
}

#[test]
fn step_size_and_interval_change_only_through_the_seven_day_queue() {
    let s = setup();
    let looser = AssetConfig {
        max_ref_step_bps: 500,
        min_ref_interval_secs: MIN_REF_INTERVAL_SECS,
        ..guarded()
    };
    s.adapter.queue_asset_config(&s.ustry, &looser);
    s.env.ledger().set_timestamp(NOW + CONFIG_DELAY_SECS - 1);
    assert_eq!(
        s.adapter.try_apply_asset_config(&s.ustry),
        Err(Ok(AdapterError::TimelockNotExpired.into()))
    );
    // Until then the old 1 % limit holds.
    assert_eq!(
        s.adapter.try_set_ref_price(&s.ustry, &(REF + REF / 50)),
        Err(Ok(AdapterError::RefStepTooLarge.into()))
    );
    s.env.ledger().set_timestamp(NOW + CONFIG_DELAY_SECS);
    s.adapter.apply_asset_config(&s.ustry);
    s.adapter.set_ref_price(&s.ustry, &(REF + REF / 50));
}

#[test]
fn the_ref_updater_is_replaced_through_the_queue() {
    let s = setup();
    let bot = Address::generate(&s.env);
    s.adapter.queue_ref_updater(&bot);
    assert_eq!(
        s.env.events().all(),
        [RefUpdaterQueued {
            ref_updater: bot.clone(),
            eta: NOW + CONFIG_DELAY_SECS
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
    assert_eq!(
        s.adapter.queued_ref_updater(),
        Some(QueuedAddress {
            address: bot.clone(),
            eta: NOW + CONFIG_DELAY_SECS
        })
    );
    s.env.ledger().set_timestamp(NOW + CONFIG_DELAY_SECS - 1);
    assert_eq!(
        s.adapter.try_apply_ref_updater(),
        Err(Ok(AdapterError::TimelockNotExpired.into()))
    );
    s.env.ledger().set_timestamp(NOW + CONFIG_DELAY_SECS);
    s.env.set_auths(&[]);
    s.adapter.apply_ref_updater();
    assert!(s.env.auths().is_empty());
    assert_eq!(
        s.env.events().all(),
        [RefUpdaterSet {
            old_ref_updater: s.admin.clone(),
            ref_updater: bot.clone()
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
    assert_eq!(s.adapter.ref_updater(), bot.clone());
    // From now on set_ref_price needs the bot's signature, not the admin's.
    let id = s.adapter.address.clone();
    s.env.mock_auths(&[MockAuth {
        address: &s.admin,
        invoke: &MockAuthInvoke {
            contract: &id,
            fn_name: "set_ref_price",
            args: (s.ustry.clone(), REF + 1).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    assert!(s.adapter.try_set_ref_price(&s.ustry, &(REF + 1)).is_err());
    s.env.mock_auths(&[MockAuth {
        address: &bot,
        invoke: &MockAuthInvoke {
            contract: &id,
            fn_name: "set_ref_price",
            args: (s.ustry.clone(), REF + 1).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    s.adapter.set_ref_price(&s.ustry, &(REF + 1));
    // The ref updater cannot change any structural setting.
    s.env.mock_auths(&[MockAuth {
        address: &bot,
        invoke: &MockAuthInvoke {
            contract: &id,
            fn_name: "queue_asset_config",
            args: (s.ustry.clone(), tighter()).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    assert!(s
        .adapter
        .try_queue_asset_config(&s.ustry, &tighter())
        .is_err());
}

#[test]
fn a_queued_ref_updater_can_be_cancelled_by_the_admin_or_the_guardian() {
    let s = setup();
    let bot = Address::generate(&s.env);
    s.adapter.queue_ref_updater(&bot);
    s.adapter.cancel_ref_updater(&s.guardian);
    assert_eq!(
        s.env.events().all(),
        [RefUpdaterCancelled {
            ref_updater: bot.clone(),
            by: s.guardian.clone()
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
    assert_eq!(s.adapter.queued_ref_updater(), None);
    s.adapter.queue_ref_updater(&bot);
    s.adapter.cancel_ref_updater(&s.admin);
    assert_eq!(
        s.adapter.try_cancel_ref_updater(&s.admin),
        Err(Ok(AdapterError::NothingQueued.into()))
    );
    let stranger = Address::generate(&s.env);
    s.adapter.queue_ref_updater(&bot);
    assert_eq!(
        s.adapter.try_cancel_ref_updater(&stranger),
        Err(Ok(AdapterError::NotAuthorized.into()))
    );
    after_delay(&s.env);
    s.adapter.apply_ref_updater();
    assert_eq!(s.adapter.ref_updater(), bot);
}

#[test]
fn there_is_no_pause_a_priced_asset_never_goes_silent() {
    // D15: the adapter has no pause, so no key can make Blend's liquidations
    // revert. New borrowing is stopped with the pool's status instead
    // (contracts/pool-guard, docs/INTERFACES.md §24).
    let s = setup();
    s.source_price(&s.ustry, REF, NOW);
    let id = s.adapter.address.clone();
    for name in ["pause", "unpause", "is_paused"] {
        let r = s
            .env
            .try_invoke_contract::<soroban_sdk::Val, soroban_sdk::Error>(
                &id,
                &Symbol::new(&s.env, name),
                (s.guardian.clone(), s.ustry.clone()).into_val(&s.env),
            );
        assert!(r.is_err(), "{name} must not exist");
    }
    assert_eq!(s.last(&s.ustry), Some(pd(REF, NOW)));
}

#[test]
fn the_source_oracle_can_be_replaced_after_the_delay() {
    let s = setup();
    let new_source = register_mock(&s.env, &s.admin, DECIMALS);
    s.adapter.queue_source_oracle(&new_source);
    let eta = NOW + CONFIG_DELAY_SECS;
    assert_eq!(
        s.env.events().all(),
        [SourceOracleQueued {
            source_oracle: new_source.clone(),
            eta
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
    assert_eq!(
        s.adapter.queued_source_oracle(),
        Some(QueuedAddress {
            address: new_source.clone(),
            eta
        })
    );
    assert_eq!(
        s.adapter.try_apply_source_oracle(),
        Err(Ok(AdapterError::TimelockNotExpired.into()))
    );
    after_delay(&s.env);
    s.adapter.apply_source_oracle();
    assert_eq!(
        s.env.events().all(),
        [SourceOracleSet {
            old_source_oracle: s.mock.address.clone(),
            source_oracle: new_source.clone()
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
    assert_eq!(s.adapter.source_oracle(), new_source.clone());
    assert_eq!(s.adapter.queued_source_oracle(), None);
    // Prices now come from the new source.
    let t = NOW + CONFIG_DELAY_SECS;
    MockOracleClient::new(&s.env, &new_source).set_price(&to_mock(&s.ustry), &REF, &t);
    assert_eq!(s.last(&s.ustry), Some(pd(REF, t)));
}

#[test]
fn a_source_with_other_decimals_is_refused_and_the_guardian_can_cancel() {
    let s = setup();
    let seven = register_mock(&s.env, &s.admin, 7);
    s.adapter.queue_source_oracle(&seven);
    after_delay(&s.env);
    assert_eq!(
        s.adapter.try_apply_source_oracle(),
        Err(Ok(AdapterError::InvalidSourceDecimals.into()))
    );
    assert_eq!(s.adapter.source_oracle(), s.mock.address);
    s.adapter.cancel_source_oracle(&s.guardian);
    assert_eq!(s.adapter.queued_source_oracle(), None);
    assert_eq!(
        s.adapter.try_cancel_source_oracle(&s.guardian),
        Err(Ok(AdapterError::NothingQueued.into()))
    );
}

#[test]
fn the_guardian_is_replaced_through_the_queue_and_cannot_block_it() {
    let s = setup();
    let next = Address::generate(&s.env);
    s.adapter.queue_guardian(&next);
    assert_eq!(
        s.env.events().all(),
        [GuardianQueued {
            guardian: next.clone(),
            eta: NOW + CONFIG_DELAY_SECS
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
    // The guardian's signature cannot cancel its own replacement.
    let id = s.adapter.address.clone();
    s.env.mock_auths(&[MockAuth {
        address: &s.guardian,
        invoke: &MockAuthInvoke {
            contract: &id,
            fn_name: "cancel_guardian",
            args: ().into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    assert!(s.adapter.try_cancel_guardian().is_err());
    s.env.mock_all_auths();
    assert!(s.adapter.try_apply_guardian().is_err());
    after_delay(&s.env);
    s.adapter.apply_guardian();
    assert_eq!(
        s.env.events().all(),
        [GuardianSet {
            old_guardian: s.guardian.clone(),
            guardian: next.clone()
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
    assert_eq!(s.adapter.guardian(), next.clone());
    // The old guardian has no rights left; the new one has.
    s.adapter.queue_source_oracle(&s.mock.address);
    assert_eq!(
        s.adapter.try_cancel_source_oracle(&s.guardian),
        Err(Ok(AdapterError::NotAuthorized.into()))
    );
    s.adapter.cancel_source_oracle(&next);
    // The admin can cancel a queued guardian.
    s.adapter.queue_guardian(&s.guardian);
    s.adapter.cancel_guardian();
    assert_eq!(s.adapter.queued_guardian(), None);
}

#[test]
fn the_guardian_cannot_cancel_its_own_replacement_or_the_admin_transfer() {
    // Guardian lock-out: a guardian key (stolen or rogue) must not be able to
    // keep itself in place or stop the admin moving to a new multisig.
    let s = setup();
    let next = Address::generate(&s.env);
    let id = s.adapter.address.clone();
    s.adapter.queue_guardian(&next);

    // 1. cancel_guardian signed by the guardian: rejected, the queue stays.
    s.env.mock_auths(&[MockAuth {
        address: &s.guardian,
        invoke: &MockAuthInvoke {
            contract: &id,
            fn_name: "cancel_guardian",
            args: ().into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    assert!(s.adapter.try_cancel_guardian().is_err());
    assert_eq!(
        s.adapter.queued_guardian(),
        Some(QueuedAddress {
            address: next.clone(),
            eta: NOW + CONFIG_DELAY_SECS
        })
    );

    // 2. The guardian's cancel rights for other queues do not reach this one:
    //    there is no cancel_* that takes the guardian as caller for it.
    let r = s
        .env
        .try_invoke_contract::<soroban_sdk::Val, soroban_sdk::Error>(
            &id,
            &Symbol::new(&s.env, "cancel_guardian"),
            (s.guardian.clone(),).into_val(&s.env),
        );
    assert!(r.is_err());

    // 3. The admin transfer: the guardian can neither propose, cancel (by
    //    re-proposing the current admin) nor accept it.
    let multisig = Address::generate(&s.env);
    s.env.mock_all_auths();
    s.adapter.set_admin(&multisig);
    s.env.mock_auths(&[MockAuth {
        address: &s.guardian,
        invoke: &MockAuthInvoke {
            contract: &id,
            fn_name: "set_admin",
            args: (s.admin.clone(),).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    assert!(s.adapter.try_set_admin(&s.admin).is_err());
    s.env.mock_auths(&[MockAuth {
        address: &s.guardian,
        invoke: &MockAuthInvoke {
            contract: &id,
            fn_name: "accept_admin",
            args: ().into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    assert!(s.adapter.try_accept_admin().is_err());
    assert_eq!(s.adapter.pending_admin(), Some(multisig.clone()));

    // 4. Both changes complete without the guardian.
    s.env.mock_all_auths();
    s.adapter.accept_admin();
    assert_eq!(s.adapter.admin(), multisig);
    after_delay(&s.env);
    s.adapter.apply_guardian();
    assert_eq!(s.adapter.guardian(), next);

    // Only the admin can cancel a queued guardian.
    s.adapter.queue_guardian(&s.guardian);
    s.adapter.cancel_guardian();
    assert_eq!(s.env.auths()[0].0, multisig);
    assert_eq!(
        s.env.events().all(),
        [GuardianCancelled {
            guardian: s.guardian.clone()
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
}

#[test]
fn anyone_can_extend_the_ttl_of_every_entry() {
    use soroban_sdk::testutils::storage::{Instance as _, Persistent as _};
    let s = setup();
    s.adapter.queue_asset_config(&s.ustry, &tighter());
    s.adapter.set_ref_price(&s.ustry, &REF);
    s.source_price(&s.ustry, REF, NOW);
    s.adapter.poke(&s.ustry);
    let id = s.adapter.address.clone();
    // Let the entries age, then extend.
    let seq = s.env.ledger().sequence();
    s.env.ledger().set_sequence_number(seq + 10 * 17_280);
    s.env.set_auths(&[]);
    s.adapter.extend_ttl();
    s.env.as_contract(&id, || {
        let full = 30 * 17_280;
        assert_eq!(s.env.storage().instance().get_ttl(), full);
        for key in [
            crate::DataKey::Config(s.ustry.clone()),
            crate::DataKey::Config(s.usdc.clone()),
            crate::DataKey::QueuedConfig(s.ustry.clone()),
            crate::DataKey::RefStepAt(s.ustry.clone()),
            crate::DataKey::LastGood(s.ustry.clone()),
        ] {
            assert_eq!(s.env.storage().persistent().get_ttl(&key), full);
        }
    });
}

// -------------------------------------------------------------------------
// D11: the confirmation window
// -------------------------------------------------------------------------

/// A guarded asset with the window on, and the source history oldest first.
fn windowed_asset(s: &Setup, records: &[(i128, u64)]) -> Asset {
    let asset = Asset::Stellar(Address::generate(&s.env));
    s.adapter.set_asset_config(&asset, &windowed());
    for (price, ts) in records {
        s.source_price(&asset, *price, *ts);
    }
    asset
}

#[test]
fn bands_classify_prices() {
    let c = guarded();
    assert_eq!(band_of(&c, 0), None);
    assert_eq!(band_of(&c, FLOOR - 1), Some(Band::Below));
    assert_eq!(band_of(&c, FLOOR), Some(Band::Inside));
    assert_eq!(band_of(&c, BAND), Some(Band::Inside));
    assert_eq!(band_of(&c, BAND + 1), Some(Band::Above));
    assert_eq!(band_of(&c, i128::MAX), Some(Band::Above));
    let no_floor = AssetConfig {
        low_band_bps: 10_000,
        ..c
    };
    assert_eq!(band_of(&no_floor, 1), Some(Band::Inside));
}

#[test]
fn a_pump_above_the_band_falls_back_to_the_last_good_price() {
    // The breaker-griefing attack: an undercollateralised borrower pumps the
    // source above the band to make the adapter return None and block their
    // own liquidation. With the window, Blend keeps a price.
    let s = setup();
    let asset = windowed_asset(
        &s,
        &[(REF, NOW - 900), (REF - 5, NOW - 300), (100 * REF, NOW)],
    );
    assert_eq!(s.last(&asset), Some(pd(REF - 5, NOW - 300)));
    // A good record above the cap is capped like any other.
    let asset = windowed_asset(&s, &[(11 * ONE / 10, NOW - 300), (100 * REF, NOW)]);
    assert_eq!(s.last(&asset), Some(pd(CAP, NOW - 300)));
    // Once every record of the window is above the band, the cap (D15).
    let asset = windowed_asset(&s, &[(REF, NOW - WINDOW - 1), (100 * REF, NOW)]);
    assert_eq!(s.last(&asset), Some(pd(CAP, NOW)));
}

#[test]
fn a_pump_held_above_the_band_for_three_hours_never_halts_liquidations() {
    // D15: the honest source has fallen to 0.90 × ref (inside the bands) and
    // a keeper poked it once. An underwater borrower then holds the source at
    // 100× for three hours to escape liquidation. The adapter answers every
    // read with the stored last good price (0.945), never None and never
    // the cap, so the borrower stays liquidatable for the whole hold.
    let s = setup();
    let honest = REF * 90 / 100;
    let asset = windowed_asset(&s, &[(REF, NOW - 600)]);
    s.source_price(&asset, honest, NOW);
    assert_eq!(s.adapter.poke(&asset), Some(pd(honest, NOW)));
    assert_eq!(s.adapter.last_good_price(&asset), Some(pd(honest, NOW)));

    // 1,000 units against 800 USDC: underwater at the honest price
    // (1,000 × 0.945 × 0.80 = 756), healthy at the cap (856.8).
    let collateral = 1_000 * 10_000_000; // token units, 7 decimals
    let debt = 800 * 10_000_000; // USDC, 7 decimals
    assert!(max_borrow(collateral, CAP, C_FACTOR, ONE) > debt);
    let mut t = NOW + 300;
    while t <= NOW + 3 * 3_600 {
        s.env.ledger().set_timestamp(t);
        s.source_price(&asset, 100 * REF, t);
        let p = s.last(&asset).expect("never None while pushed up");
        assert_eq!(p, pd(honest, NOW), "t+{}s: the last good price", t - NOW);
        assert!(
            max_borrow(collateral, p.price, C_FACTOR, ONE) < debt,
            "liquidatable"
        );
        t += 300;
    }
    // The pushed reads never replace the stored price.
    assert_eq!(s.adapter.last_good_price(&asset), Some(pd(honest, NOW)));

    // After Blend's 24 h limit the stored price can no longer stand in: the cap.
    let late = NOW + BLEND_MAX_PRICE_AGE_SECS;
    s.env.ledger().set_timestamp(late);
    s.source_price(&asset, 100 * REF, late);
    assert_eq!(s.last(&asset), Some(pd(CAP, late)));
}

#[test]
fn the_stored_last_good_price_follows_fresh_reads_and_a_keeper_can_poke_it() {
    let s = setup();
    // Not stored: a stale price, a pump, and any `lastprice` read (D16:
    // `lastprice` writes nothing, only `poke` does).
    s.source_price(&s.ustry, REF, NOW - MAX_AGE - 1);
    assert_eq!(s.adapter.poke(&s.ustry), None);
    assert_eq!(s.adapter.last_good_price(&s.ustry), None);
    s.source_price(&s.ustry, 100 * REF, NOW);
    assert_eq!(
        s.adapter.poke(&s.ustry),
        Some(pd(CAP, NOW)),
        "nothing stored: the cap"
    );
    assert_eq!(s.adapter.last_good_price(&s.ustry), None);
    s.env.ledger().set_timestamp(NOW + 300);
    s.source_price(&s.ustry, REF, NOW + 300);
    assert_eq!(s.last(&s.ustry), Some(pd(REF, NOW + 300)));
    assert_eq!(
        s.adapter.last_good_price(&s.ustry),
        None,
        "a read stores nothing"
    );
    // A poke stores a fresh in-band price, and a drop below the band.
    s.adapter.poke(&s.ustry);
    assert_eq!(
        s.adapter.last_good_price(&s.ustry),
        Some(pd(REF, NOW + 300))
    );
    s.env.ledger().set_timestamp(NOW + 600);
    s.source_price(&s.ustry, ONE / 2, NOW + 600);
    s.adapter.poke(&s.ustry);
    assert_eq!(
        s.adapter.last_good_price(&s.ustry),
        Some(pd(ONE / 2, NOW + 600))
    );
    // A pump now falls back to the fallen price, not to an older higher one,
    // but a drop older than the window (here 0) stands in only at the lower
    // band edge (D16).
    s.env.ledger().set_timestamp(NOW + 900);
    s.source_price(&s.ustry, 100 * REF, NOW + 900);
    assert_eq!(s.last(&s.ustry), Some(pd(FLOOR, NOW + 600)));
    // A price over the cap is stored at the cap (D16).
    s.env.ledger().set_timestamp(NOW + 1_200);
    s.source_price(&s.ustry, BAND, NOW + 1_200);
    s.adapter.poke(&s.ustry);
    assert_eq!(
        s.adapter.last_good_price(&s.ustry),
        Some(pd(CAP, NOW + 1_200))
    );
    // Fixed assets store nothing.
    s.adapter.poke(&s.usdc);
    assert_eq!(s.adapter.last_good_price(&s.usdc), None);
}

#[test]
fn the_window_never_holds_back_a_drop() {
    // D14: the window only covers prices above the band. A fall below the
    // band passes at once even when in-band records are in the window.
    let s = setup();
    let asset = windowed_asset(&s, &[(REF, NOW - 600), (ONE / 2, NOW)]);
    assert_eq!(s.last(&asset), Some(pd(ONE / 2, NOW)));
}

#[test]
fn with_the_window_off_a_pump_falls_back_to_the_stored_price() {
    let s = setup();
    s.source_price(&s.ustry, REF, NOW - 300);
    s.source_price(&s.ustry, REF * 9 / 10, NOW);
    assert_eq!(s.adapter.poke(&s.ustry), Some(pd(REF * 9 / 10, NOW)));
    s.source_price(&s.ustry, 100 * REF, NOW + 1);
    s.env.ledger().set_timestamp(NOW + 1);
    // The in-band 0.9 × ref poked just before is the last good price (D15).
    assert_eq!(s.last(&s.ustry), Some(pd(REF * 9 / 10, NOW)));
    // A stored drop below the band stands in only at the band edge once it
    // is older than the window (0 here, D16).
    s.source_price(&s.ustry, ONE / 2, NOW + 1);
    s.adapter.poke(&s.ustry);
    s.env.ledger().set_timestamp(NOW + 2);
    s.source_price(&s.ustry, 100 * REF, NOW + 2);
    assert_eq!(s.last(&s.ustry), Some(pd(FLOOR, NOW + 1)));
}

#[test]
fn the_window_needs_a_fresh_latest_price() {
    let s = setup();
    let asset = windowed_asset(&s, &[(REF, NOW - 1_200), (100 * REF, NOW - MAX_AGE - 1)]);
    assert_eq!(s.last(&asset), None, "stale latest: no fallback either");
}

#[test]
fn a_source_without_history_falls_back_to_the_stored_price() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let source = env.register(bad_sources::NoHistorySource, ());
    let (adapter, asset) = adapter_over_with(&env, &source, &windowed());
    let src = bad_sources::NoHistorySourceClient::new(&env, &source);
    src.set(&pd(ONE / 2, NOW));
    assert_eq!(adapter.poke(&asset), Some(pd(ONE / 2, NOW)));
    src.set(&pd(100 * REF, NOW + 1));
    env.ledger().set_timestamp(NOW + 1);
    assert_eq!(
        adapter.lastprice(&asset),
        Some(pd(ONE / 2, NOW)),
        "stored, not the window"
    );
    src.set(&pd(REF, NOW));
    assert_eq!(
        adapter.lastprice(&asset),
        Some(pd(REF, NOW)),
        "in band: history not read"
    );
}

#[test]
fn no_windowed_price_can_exceed_the_cap() {
    // Random histories and latest prices through the contract: every answer
    // stays at or below the cap and is never older than the window.
    let s = setup();
    let cap = cap_price(&windowed()).unwrap();
    let mut x: u64 = 0x5_EED0_FA11_u64;
    let mut next = || {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        x
    };
    let mut fallbacks = 0;
    for round in 0..60u64 {
        let asset = Asset::Stellar(Address::generate(&s.env));
        if s.adapter.assets().len() >= MAX_ASSETS {
            break;
        }
        s.adapter.set_asset_config(&asset, &windowed());
        let mut ts = NOW - 7_200;
        for _ in 0..(next() % 20) {
            ts += next() % 600 + 1;
            let price = REF * ((next() % 400) as i128) / 100 - REF / 2;
            s.source_price(&asset, price, ts.min(NOW - 1));
        }
        let latest = REF * ((next() % 20_000) as i128) / 100;
        s.source_price(&asset, latest, NOW);
        if let Some(out) = s.last(&asset) {
            assert!(
                out.price > 0 && out.price <= cap,
                "round {round}: {}",
                out.price
            );
            assert!(NOW - out.timestamp <= WINDOW);
            if out.timestamp != NOW {
                fallbacks += 1;
            }
        }
    }
    assert!(fallbacks > 5, "{fallbacks}");
}

// -------------------------------------------------------------------------
// D16: panel review fixes
// -------------------------------------------------------------------------

#[test]
fn a_ref_drop_cannot_drag_the_answer_below_the_live_market() {
    // Finding B: a stolen ref-updater key sets the RWA ref to 1 stroop, the
    // honest source is then far above the new band and every borrower would
    // be priced at ~0. D16 ties a fall to the fresh source price.
    let s = setup();
    s.source_price(&s.ustry, REF, NOW);
    assert_eq!(
        s.adapter.try_set_ref_price(&s.ustry, &1),
        Err(Ok(AdapterError::RefBelowSource.into()))
    );
    // The lowest allowed ref keeps the cap at the source price.
    let lowest = REF * BPS_I128 / (BPS_I128 + 200) + 1;
    assert_eq!(
        s.adapter.try_set_ref_price(&s.ustry, &(lowest - 2)),
        Err(Ok(AdapterError::RefBelowSource.into()))
    );
    s.adapter.set_ref_price(&s.ustry, &lowest);
    assert_eq!(
        s.last(&s.ustry).unwrap().price,
        REF,
        "still the market price"
    );
    // A stale source allows one step per interval only.
    s.env.ledger().set_timestamp(NOW + REF_INTERVAL);
    assert_eq!(
        s.adapter.try_set_ref_price(&s.ustry, &(lowest / 2)),
        Err(Ok(AdapterError::RefStepTooLarge.into()))
    );
    let stepped = lowest - lowest / 100;
    s.adapter.set_ref_price(&s.ustry, &stepped);
    assert_eq!(
        s.adapter
            .try_set_ref_price(&s.ustry, &(stepped - stepped / 200)),
        Err(Ok(AdapterError::RefStepTooSoon.into()))
    );
}

#[test]
fn the_admin_or_the_guardian_can_revoke_the_ref_updater_at_once() {
    let s = setup();
    assert_eq!(
        s.adapter.try_revoke_ref_updater(&s.guardian),
        Err(Ok(AdapterError::NoRefUpdater.into()))
    );
    let bot = Address::generate(&s.env);
    s.adapter.queue_ref_updater(&bot);
    after_delay(&s.env);
    s.adapter.apply_ref_updater();
    assert_eq!(s.adapter.ref_updater(), bot);
    // A second queued updater is dropped with the revoke.
    let other = Address::generate(&s.env);
    s.adapter.queue_ref_updater(&other);
    let stranger = Address::generate(&s.env);
    assert_eq!(
        s.adapter.try_revoke_ref_updater(&stranger),
        Err(Ok(AdapterError::NotAuthorized.into()))
    );
    s.adapter.revoke_ref_updater(&s.guardian);
    assert_eq!(
        s.env.events().all(),
        [RefUpdaterRevoked {
            ref_updater: bot.clone(),
            by: s.guardian.clone()
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
    assert_eq!(s.adapter.ref_updater(), s.admin);
    assert_eq!(s.adapter.queued_ref_updater(), None);
    // The bot can no longer move the ref.
    let id = s.adapter.address.clone();
    s.env.mock_auths(&[MockAuth {
        address: &bot,
        invoke: &MockAuthInvoke {
            contract: &id,
            fn_name: "set_ref_price",
            args: (s.ustry.clone(), REF + 1).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    assert!(s.adapter.try_set_ref_price(&s.ustry, &(REF + 1)).is_err());
}

#[test]
fn a_queued_config_cannot_restore_an_old_ref_and_expires() {
    let s = setup();
    s.adapter.queue_asset_config(&s.ustry, &tighter());
    // The ref updater follows the market down after the change was queued.
    let down = REF * 7 / 10;
    s.source_price(&s.ustry, down, NOW);
    s.adapter.set_ref_price(&s.ustry, &down);
    after_delay(&s.env);
    // The change still applies, but with the live ref, never the queued one.
    s.adapter.apply_asset_config(&s.ustry);
    let applied = s.adapter.asset_config(&s.ustry).unwrap();
    assert_eq!(applied.ref_price, down);
    assert_eq!(applied.cap_bps, tighter().cap_bps);
    // Queued again from the live ref, it applies within the grace period only.
    s.adapter.queue_asset_config(
        &s.ustry,
        &AssetConfig {
            ref_price: down,
            ..tighter()
        },
    );
    let eta = s.env.ledger().timestamp() + CONFIG_DELAY_SECS;
    s.env.ledger().set_timestamp(eta + QUEUE_GRACE_SECS + 1);
    assert_eq!(
        s.adapter.try_apply_asset_config(&s.ustry),
        Err(Ok(AdapterError::QueuedChangeExpired.into()))
    );
    s.env.ledger().set_timestamp(eta + QUEUE_GRACE_SECS);
    s.adapter.apply_asset_config(&s.ustry);
}

#[test]
fn queued_addresses_and_admin_proposals_expire() {
    let s = setup();
    let g = Address::generate(&s.env);
    s.adapter.queue_guardian(&g);
    s.env
        .ledger()
        .set_timestamp(NOW + CONFIG_DELAY_SECS + QUEUE_GRACE_SECS + 1);
    assert_eq!(
        s.adapter.try_apply_guardian(),
        Err(Ok(AdapterError::QueuedChangeExpired.into()))
    );
    let new_admin = Address::generate(&s.env);
    s.adapter.set_admin(&new_admin);
    let t = s.env.ledger().timestamp();
    s.env.ledger().set_timestamp(t + QUEUE_GRACE_SECS + 1);
    assert_eq!(
        s.adapter.try_accept_admin(),
        Err(Ok(AdapterError::QueuedChangeExpired.into()))
    );
    s.adapter.set_admin(&new_admin);
    s.adapter.accept_admin();
    assert_eq!(s.adapter.admin(), new_admin);
}

#[test]
fn a_pushed_down_record_pinned_by_a_pump_stands_in_for_the_window_only() {
    // Finding C: one record pushed below the band, poked into storage, then
    // the source is held above the hard band. The dip stands in for at most
    // `window_secs`, then the answer is raised to the lower band edge.
    let s = setup();
    let asset = windowed_asset(&s, &[(REF, NOW - 600)]);
    let dip = ONE / 2;
    s.source_price(&asset, dip, NOW);
    assert_eq!(
        s.adapter.poke(&asset),
        Some(pd(dip, NOW)),
        "the dip passes (D14)"
    );
    let mut t = NOW + 300;
    while t <= NOW + 3 * 3_600 {
        s.env.ledger().set_timestamp(t);
        s.source_price(&asset, 100 * REF, t);
        let p = s.last(&asset).unwrap();
        let want = if t - NOW <= WINDOW { dip } else { FLOOR };
        assert_eq!(p, pd(want, NOW), "t+{}s", t - NOW);
        t += 300;
    }
}

#[test]
fn a_record_exactly_window_secs_old_still_counts() {
    let s = setup();
    let asset = windowed_asset(&s, &[(REF * 9 / 10, NOW - WINDOW)]);
    s.source_price(&asset, 100 * REF, NOW);
    assert_eq!(s.last(&asset), Some(pd(REF * 9 / 10, NOW - WINDOW)));
    let late = windowed_asset(&s, &[(REF * 9 / 10, NOW - WINDOW - 1)]);
    s.source_price(&late, 100 * REF, NOW);
    assert_eq!(
        s.last(&late),
        Some(pd(CAP, NOW)),
        "one second too old: the cap"
    );
}

#[test]
fn lastprice_writes_no_storage() {
    // Finding E: a Blend transaction's footprint must not depend on whether a
    // new source record arrived after simulation. Only `poke` writes.
    let s = setup();
    for (price, ts) in [
        (REF, NOW),
        (ONE / 2, NOW + 1),
        (BAND, NOW + 2),
        (100 * REF, NOW + 3),
    ] {
        s.env.ledger().set_timestamp(ts);
        s.source_price(&s.ustry, price, ts);
        s.last(&s.ustry);
        assert_eq!(s.adapter.last_good_price(&s.ustry), None, "{price}");
    }
}

#[test]
fn lastprice_keeps_the_stored_price_alive() {
    // A stopped keeper must not let `LastGood` expire under a later read.
    let s = setup();
    s.source_price(&s.ustry, REF, NOW);
    s.adapter.poke(&s.ustry);
    let key = crate::DataKey::LastGood(s.ustry.clone());
    use soroban_sdk::testutils::storage::Persistent as _;
    let ttl = |s: &Setup| {
        s.env.as_contract(&s.adapter.address, || {
            s.env.storage().persistent().get_ttl(&key)
        })
    };
    let before = ttl(&s);
    s.env
        .ledger()
        .with_mut(|l| l.sequence_number += before - 1_000);
    s.env.ledger().set_timestamp(NOW + 1);
    s.source_price(&s.ustry, REF, NOW + 1);
    s.last(&s.ustry);
    assert!(ttl(&s) > 500_000, "TTL extended by lastprice");
}

#[test]
fn a_source_swap_clears_stored_prices_and_needs_the_same_base() {
    let s = setup();
    s.source_price(&s.ustry, REF, NOW);
    s.adapter.poke(&s.ustry);
    assert!(s.adapter.last_good_price(&s.ustry).is_some());
    let eur = s.env.register(
        MOCK_WASM,
        (
            s.admin.clone(),
            mock_oracle::Asset::Other(symbol_short!("EUR")),
            DECIMALS,
            300u32,
        ),
    );
    s.adapter.queue_source_oracle(&eur);
    after_delay(&s.env);
    assert_eq!(
        s.adapter.try_apply_source_oracle(),
        Err(Ok(AdapterError::InvalidSourceBase.into()))
    );
    let usd = register_mock(&s.env, &s.admin, DECIMALS);
    s.adapter.queue_source_oracle(&usd);
    after_delay(&s.env);
    s.adapter.apply_source_oracle();
    assert_eq!(s.adapter.last_good_price(&s.ustry), None);
}

#[test]
fn extend_ttl_range_extends_a_slice_of_the_assets() {
    use soroban_sdk::testutils::storage::Persistent as _;
    let s = setup();
    let id = s.adapter.address.clone();
    let seq = s.env.ledger().sequence();
    s.env.ledger().set_sequence_number(seq + 10 * 17_280);
    s.adapter.extend_ttl_range(&1, &5);
    s.env.as_contract(&id, || {
        let full = 30 * 17_280;
        let usdc = s
            .env
            .storage()
            .persistent()
            .get_ttl(&crate::DataKey::Config(s.usdc.clone()));
        let ustry = s
            .env
            .storage()
            .persistent()
            .get_ttl(&crate::DataKey::Config(s.ustry.clone()));
        assert_eq!(usdc, full, "asset 1 extended");
        assert!(ustry < full, "asset 0 not touched");
    });
}

#[test]
fn a_clamp_to_the_cap_is_reported() {
    let s = setup();
    // Held just under the hard band: the cap, and a `price_capped` event.
    let held = BAND;
    s.source_price(&s.ustry, held, NOW);
    assert_eq!(s.last(&s.ustry), Some(pd(CAP, NOW)));
    assert_eq!(
        s.env.events().all(),
        [PriceCapped {
            asset: s.ustry.clone(),
            price: held,
            cap_price: CAP,
            ref_price: REF,
            timestamp: NOW
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
}

// -------------------------------------------------------------------------
// D17: a NAV feed confirms a fall before it passes
// -------------------------------------------------------------------------

/// RedStone's SEP-40 feed uses 8 decimals (docs/INTERFACES.md §27).
const NAV_DECIMALS: u32 = 8;
const NAV_ONE: i128 = 100_000_000;
/// (MAX_WINDOW_RECORDS − 1) × 300 s: the longest confirmation the mock allows.
const CONFIRM: u64 = 3_300;
const NAV_AGE: u64 = 46_800;
/// min(nav, ref) × (1 − 3 %) with nav = ref = 1.05.
const LINE: i128 = 10_185 * ONE / 10_000;
const LOW: i128 = 70 * ONE / 100;

fn nav_cfg(asset: &Asset) -> AssetConfig {
    AssetConfig {
        nav_asset: NavAsset::Feed(asset.clone()),
        disagree_bps: 300,
        confirm_secs: CONFIRM,
        nav_max_age_secs: NAV_AGE,
        fallback_secs: 0,
        ..guarded()
    }
}

struct NavSetup<'a> {
    s: Setup<'a>,
    nav: MockOracleClient<'a>,
}

impl NavSetup<'_> {
    /// Write a NAV record for USTRY (8 decimals).
    fn nav_price(&self, price: i128, timestamp: u64) {
        self.nav
            .set_price(&to_mock(&self.s.ustry), &price, &timestamp);
    }

    /// Source records for USTRY every 300 s, oldest first, the last at `end`.
    fn feed(&self, end: u64, prices: &[i128]) {
        let n = prices.len() as u64;
        for (i, p) in prices.iter().enumerate() {
            self.s
                .source_price(&self.s.ustry, *p, end - 300 * (n - 1 - i as u64));
        }
    }

    fn last(&self) -> Option<PriceData> {
        self.s.last(&self.s.ustry)
    }
}

/// `n` records at the ref followed by `low` records at `LOW`.
fn ref_then_low(n: usize, low: usize) -> std::vec::Vec<i128> {
    let mut v = std::vec![REF; n];
    v.extend(std::iter::repeat_n(LOW, low));
    v
}

/// Mock source (14 decimals), mock NAV feed (8 decimals) and an adapter
/// reading both; USTRY guarded with the NAV check, USDC fixed.
fn nav_setup() -> NavSetup<'static> {
    nav_setup_with(nav_cfg)
}

/// `nav_setup` with another USTRY config.
fn nav_setup_with(cfg: fn(&Asset) -> AssetConfig) -> NavSetup<'static> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let admin = Address::generate(&env);
    let guardian = Address::generate(&env);
    let mock_id = register_mock(&env, &admin, DECIMALS);
    let nav_id = register_mock(&env, &admin, NAV_DECIMALS);
    let adapter_id = env.register(
        AegisAdapter,
        (
            admin.clone(),
            guardian.clone(),
            mock_id.clone(),
            Some(nav_id.clone()),
        ),
    );
    let s = Setup {
        mock: MockOracleClient::new(&env, &mock_id),
        adapter: AegisAdapterClient::new(&env, &adapter_id),
        ustry: Asset::Stellar(Address::generate(&env)),
        usdc: Asset::Stellar(Address::generate(&env)),
        env: env.clone(),
        admin,
        guardian,
    };
    s.adapter.set_asset_config(&s.ustry, &cfg(&s.ustry));
    s.adapter.set_asset_config(&s.usdc, &fixed_one());
    NavSetup {
        nav: MockOracleClient::new(&env, &nav_id),
        s,
    }
}

#[test]
fn d17_a_one_record_push_is_held_at_the_nav_line() {
    let n = nav_setup();
    n.nav_price(105 * NAV_ONE / 100, NOW - 1_000);
    n.feed(NOW, &ref_then_low(11, 1));
    assert_eq!(n.last(), Some(pd(LINE, NOW)));
    assert_eq!(
        n.s.env.events().all(),
        [
            PriceBelowBand {
                asset: n.s.ustry.clone(),
                price: LOW,
                ref_price: REF,
                timestamp: NOW,
            }
            .to_xdr(&n.s.env, &n.s.adapter.address),
            PriceUnconfirmed {
                asset: n.s.ustry.clone(),
                price: LOW,
                nav: REF,
                answered: LINE,
                timestamp: NOW,
            }
            .to_xdr(&n.s.env, &n.s.adapter.address),
        ]
    );
    assert_eq!(
        n.s.adapter.nav_price(&n.s.ustry),
        Some(pd(REF, NOW - 1_000))
    );
}

#[test]
fn d17_a_fall_confirmed_by_two_thirds_of_the_records_passes() {
    let n = nav_setup();
    n.nav_price(105 * NAV_ONE / 100, NOW - 1_000);
    // 7 of 12 records below the line: not yet two thirds.
    n.feed(NOW, &ref_then_low(5, 7));
    assert_eq!(n.last(), Some(pd(LINE, NOW)));
    // 300 s later the oldest record has left the span: 8 of 12.
    n.s.env.ledger().set_timestamp(NOW + 300);
    n.s.source_price(&n.s.ustry, LOW, NOW + 300);
    assert_eq!(n.last(), Some(pd(LOW, NOW + 300)));
}

#[test]
fn d17_a_nav_markdown_passes_at_once() {
    let n = nav_setup();
    n.nav_price(72 * NAV_ONE / 100, NOW - 1_000);
    n.feed(NOW, &ref_then_low(11, 1));
    // line = 0.72 × 0.97 = 0.6984 ≤ 0.70: the NAV agrees, the price passes.
    assert_eq!(n.last(), Some(pd(LOW, NOW)));
    assert_eq!(
        n.s.env.events().all(),
        [PriceBelowBand {
            asset: n.s.ustry.clone(),
            price: LOW,
            ref_price: REF,
            timestamp: NOW,
        }
        .to_xdr(&n.s.env, &n.s.adapter.address)],
        "price_below_band only"
    );
}

#[test]
fn d17_a_pumped_nav_never_lifts_the_line_above_the_ref() {
    let n = nav_setup();
    n.nav_price(100 * NAV_ONE, NOW - 1_000);
    n.feed(NOW, &ref_then_low(11, 1));
    assert_eq!(n.last(), Some(pd(LINE, NOW)), "min(nav, ref)");
    // A price above ref × (1 − disagree) is not touched, whatever the NAV says.
    n.s.source_price(&n.s.ustry, 103 * ONE / 100, NOW);
    assert_eq!(n.last(), Some(pd(103 * ONE / 100, NOW)));
    // And the cap still holds above.
    n.s.source_price(&n.s.ustry, 2 * ONE, NOW);
    assert_eq!(n.last(), Some(pd(CAP, NOW)));
}

#[test]
fn d17_a_missing_stale_or_cut_nav_gives_d16() {
    let n = nav_setup();
    n.feed(NOW, &ref_then_low(11, 1));
    assert_eq!(n.last(), Some(pd(LOW, NOW)), "no NAV record");
    n.nav_price(REF / 1_000_000, NOW - NAV_AGE - 1);
    assert_eq!(n.last(), Some(pd(LOW, NOW)), "stale NAV");
    n.nav_price(REF / 1_000_000, NOW - NAV_AGE);
    assert_eq!(
        n.last(),
        Some(pd(LINE, NOW)),
        "exactly nav_max_age is fresh"
    );
    n.nav_price(0, NOW - 10);
    assert_eq!(n.last(), Some(pd(LOW, NOW)), "zero NAV");
    n.nav_price(-NAV_ONE, NOW - 5);
    assert_eq!(n.last(), Some(pd(LOW, NOW)), "negative NAV");
    n.nav_price(NAV_ONE / 100, NOW - 1);
    assert_eq!(n.last(), Some(pd(LOW, NOW)), "a NAV cut lowers the line");
    n.nav_price(REF / 1_000_000, NOW + 1);
    assert_eq!(n.last(), Some(pd(LOW, NOW)), "NAV in the future");
}

mod nav_sources {
    use crate::{Asset, PriceData};
    use soroban_sdk::{contract, contractimpl, symbol_short, Env};

    /// A NAV feed that passes the checks and then traps on `lastprice`.
    #[contract]
    pub struct TrappingNav;

    #[contractimpl]
    impl TrappingNav {
        pub fn decimals(_e: Env) -> u32 {
            8
        }
        pub fn base(_e: Env) -> Asset {
            Asset::Other(symbol_short!("USD"))
        }
        pub fn lastprice(_e: Env, _asset: Asset) -> Option<PriceData> {
            panic!("nav failure")
        }
    }

    /// A NAV feed priced in another base.
    #[contract]
    pub struct OtherBaseNav;

    #[contractimpl]
    impl OtherBaseNav {
        pub fn decimals(_e: Env) -> u32 {
            8
        }
        pub fn base(e: Env) -> Asset {
            Asset::Stellar(e.current_contract_address())
        }
    }
}

fn adapter_with_nav<'a>(
    env: &Env,
    nav: Address,
) -> (AegisAdapterClient<'a>, MockOracleClient<'a>, Asset) {
    let admin = Address::generate(env);
    let mock_id = register_mock(env, &admin, DECIMALS);
    let adapter = AegisAdapterClient::new(
        env,
        &env.register(
            AegisAdapter,
            (admin, Address::generate(env), mock_id.clone(), Some(nav)),
        ),
    );
    let asset = Asset::Stellar(Address::generate(env));
    adapter.set_asset_config(&asset, &nav_cfg(&asset));
    (adapter, MockOracleClient::new(env, &mock_id), asset)
}

#[test]
fn d17_a_trapping_nav_feed_gives_d16() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let (adapter, mock, asset) = adapter_with_nav(&env, env.register(nav_sources::TrappingNav, ()));
    for (i, p) in ref_then_low(11, 1).iter().enumerate() {
        mock.set_price(&to_mock(&asset), p, &(NOW - 300 * (11 - i as u64)));
    }
    assert_eq!(adapter.lastprice(&asset), Some(pd(LOW, NOW)));
    assert_eq!(adapter.nav_price(&asset), None);
}

#[test]
fn d17_nav_feeds_with_another_base_or_too_many_decimals_are_refused() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let mock_id = register_mock(&env, &admin, DECIMALS);
    let deploy = |nav: Address| {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            env.register(
                AegisAdapter,
                (
                    admin.clone(),
                    Address::generate(&env),
                    mock_id.clone(),
                    Some(nav),
                ),
            )
        }))
        .is_ok()
    };
    assert!(!deploy(env.register(nav_sources::OtherBaseNav, ())));
    assert!(!deploy(
        env.register(bad_sources::TooManyDecimalsSource, ())
    ));
    let eur = env.register(
        MOCK_WASM,
        (
            admin.clone(),
            mock_oracle::Asset::Other(symbol_short!("EUR")),
            8u32,
            43_200u32,
        ),
    );
    assert!(!deploy(eur));
    assert!(deploy(register_mock(&env, &admin, NAV_DECIMALS)));
}

#[test]
#[should_panic(expected = "Error(Contract, #18)")] // AdapterError::InvalidNavOracle
fn d17_a_nav_feed_in_another_base_fails_with_invalid_nav_oracle() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let mock_id = register_mock(&env, &admin, DECIMALS);
    env.register(
        AegisAdapter,
        (
            admin,
            Address::generate(&env),
            mock_id,
            Some(env.register(nav_sources::OtherBaseNav, ())),
        ),
    );
}

#[test]
fn d17_short_history_fails_open() {
    let n = nav_setup();
    n.nav_price(105 * NAV_ONE / 100, NOW - 1_000);
    n.feed(NOW, &[REF, LOW]);
    assert_eq!(n.last(), Some(pd(LOW, NOW)), "records do not reach back");
}

#[test]
fn d17_the_guardian_switches_the_check_off_at_once_and_only_the_queue_turns_it_on() {
    let n = nav_setup();
    let s = &n.s;
    n.nav_price(105 * NAV_ONE / 100, NOW - 1_000);
    n.feed(NOW, &ref_then_low(11, 1));
    assert_eq!(n.last(), Some(pd(LINE, NOW)));
    let stranger = Address::generate(&s.env);
    assert_eq!(
        s.adapter.try_nav_off(&stranger, &s.ustry),
        Err(Ok(AdapterError::NotAuthorized.into()))
    );
    s.adapter.nav_off(&s.guardian, &s.ustry);
    assert_eq!(
        s.env.events().all(),
        [NavSwitchedOff {
            asset: s.ustry.clone(),
            by: s.guardian.clone(),
        }
        .to_xdr(&s.env, &s.adapter.address)]
    );
    assert_eq!(n.last(), Some(pd(LOW, NOW)), "D16 again");
    assert_eq!(s.adapter.asset_config(&s.ustry), Some(guarded()));
    assert_eq!(
        s.adapter.try_nav_off(&s.admin, &s.ustry),
        Err(Ok(AdapterError::NoNavCheck.into()))
    );
    assert_eq!(
        s.adapter.try_nav_off(&s.admin, &s.usdc),
        Err(Ok(AdapterError::NoNavCheck.into()))
    );
    // Back on only through the 7-day queue.
    s.adapter.queue_asset_config(&s.ustry, &nav_cfg(&s.ustry));
    after_delay(&s.env);
    s.adapter.apply_asset_config(&s.ustry);
    let t = s.env.ledger().timestamp();
    n.nav_price(105 * NAV_ONE / 100, t - 10);
    n.feed(t, &ref_then_low(11, 1));
    assert_eq!(n.last(), Some(pd(LINE, t)));
}

#[test]
fn d17_the_nav_oracle_changes_through_the_queue() {
    let n = nav_setup();
    let s = &n.s;
    let next = register_mock(&s.env, &s.admin, 18);
    s.adapter.queue_nav_oracle(&Some(next.clone()));
    assert_eq!(
        s.adapter.try_apply_nav_oracle(),
        Err(Ok(AdapterError::TimelockNotExpired.into()))
    );
    // The guardian can cancel; the admin queues again.
    s.adapter.cancel_nav_oracle(&s.guardian);
    assert_eq!(s.adapter.queued_nav_oracle(), None);
    s.adapter.queue_nav_oracle(&Some(next.clone()));
    after_delay(&s.env);
    s.adapter.apply_nav_oracle();
    assert_eq!(s.adapter.nav_oracle(), Some(next.clone()));
    // An 18-decimal NAV is rescaled to the adapter's 14.
    let t = s.env.ledger().timestamp();
    MockOracleClient::new(&s.env, &next).set_price(
        &to_mock(&s.ustry),
        &(105 * 10i128.pow(16)),
        &(t - 10),
    );
    assert_eq!(s.adapter.nav_price(&s.ustry), Some(pd(REF, t - 10)));
    // Removal: the check finds no NAV and gives D16.
    s.adapter.queue_nav_oracle(&None);
    after_delay(&s.env);
    s.adapter.apply_nav_oracle();
    assert_eq!(s.adapter.nav_oracle(), None);
    let t = s.env.ledger().timestamp();
    n.feed(t, &ref_then_low(11, 1));
    assert_eq!(n.last(), Some(pd(LOW, t)));
    // And no new NAV check can be configured without a NAV oracle.
    let other = Asset::Stellar(Address::generate(&s.env));
    assert_eq!(
        s.adapter.try_set_asset_config(&other, &nav_cfg(&other)),
        Err(Ok(AdapterError::InvalidConfig.into()))
    );
}

#[test]
fn d17_nav_fields_are_validated() {
    let n = nav_setup();
    let s = &n.s;
    let base = nav_cfg(&s.ustry);
    let bad = [
        AssetConfig {
            disagree_bps: 0,
            ..base.clone()
        },
        AssetConfig {
            disagree_bps: 10_000,
            ..base.clone()
        },
        AssetConfig {
            confirm_secs: 0,
            ..base.clone()
        },
        AssetConfig {
            confirm_secs: CONFIRM + 1,
            ..base.clone()
        },
        AssetConfig {
            nav_max_age_secs: 0,
            fallback_secs: 0,
            ..base.clone()
        },
        AssetConfig {
            nav_max_age_secs: BLEND_MAX_PRICE_AGE_SECS,
            fallback_secs: 0,
            ..base.clone()
        },
        AssetConfig {
            disagree_bps: 300,
            ..guarded()
        },
        AssetConfig {
            confirm_secs: 1,
            ..guarded()
        },
        AssetConfig {
            nav_max_age_secs: 1,
            fallback_secs: 0,
            ..guarded()
        },
        AssetConfig {
            nav_asset: NavAsset::Feed(s.usdc.clone()),
            disagree_bps: 300,
            confirm_secs: CONFIRM,
            nav_max_age_secs: NAV_AGE,
            fallback_secs: 0,
            ..fixed_one()
        },
    ];
    for c in bad.iter() {
        let asset = Asset::Stellar(Address::generate(&s.env));
        assert_eq!(
            s.adapter.try_set_asset_config(&asset, c),
            Err(Ok(AdapterError::InvalidConfig.into())),
            "{c:?}"
        );
        assert_eq!(
            s.adapter.try_queue_asset_config(&s.ustry, c),
            Err(Ok(AdapterError::InvalidConfig.into())),
            "{c:?}"
        );
    }
    let asset = Asset::Stellar(Address::generate(&s.env));
    s.adapter.set_asset_config(
        &asset,
        &AssetConfig {
            disagree_bps: 9_999,
            nav_max_age_secs: BLEND_MAX_PRICE_AGE_SECS - 1,
            fallback_secs: 0,
            ..nav_cfg(&asset)
        },
    );
    // Without a NAV oracle no NAV check can be set (the plain setup has none).
    let plain = setup();
    let a = Asset::Stellar(Address::generate(&plain.env));
    assert_eq!(
        plain.adapter.try_set_asset_config(&a, &nav_cfg(&a)),
        Err(Ok(AdapterError::InvalidConfig.into()))
    );
    assert_eq!(plain.adapter.nav_oracle(), None);
}

#[test]
fn d17_a_hold_writes_no_storage() {
    let n = nav_setup();
    n.nav_price(105 * NAV_ONE / 100, NOW - 1_000);
    n.feed(NOW, &ref_then_low(11, 1));
    let before = n.s.adapter.asset_config(&n.s.ustry);
    assert_eq!(n.last(), Some(pd(LINE, NOW)));
    assert_eq!(n.s.adapter.asset_config(&n.s.ustry), before);
    assert_eq!(n.s.adapter.last_good_price(&n.s.ustry), None);
    // `poke` stores the source record (clamped), not the held answer.
    assert_eq!(n.s.adapter.poke(&n.s.ustry), Some(pd(LINE, NOW)));
    assert_eq!(n.s.adapter.last_good_price(&n.s.ustry), Some(pd(LOW, NOW)));
}

#[test]
fn d17_a_dip_pinned_by_a_pump_is_held_at_the_line_too() {
    let n = nav_setup();
    let s = &n.s;
    let c = AssetConfig {
        window_secs: WINDOW,
        ..nav_cfg(&s.ustry)
    };
    s.adapter.queue_asset_config(&s.ustry, &c);
    after_delay(&s.env);
    s.adapter.apply_asset_config(&s.ustry);
    let t = s.env.ledger().timestamp();
    n.nav_price(105 * NAV_ONE / 100, t - 10);
    let mut p = ref_then_low(10, 1);
    p.push(100 * REF);
    n.feed(t, &p);
    // D16 would answer the dip from the window; D17 holds it at the line.
    let d16 = check_price(
        &AssetConfig {
            nav_asset: NavAsset::Off,
            disagree_bps: 0,
            confirm_secs: 0,
            nav_max_age_secs: 0,
            fallback_secs: 0,
            ..c.clone()
        },
        pd(100 * REF, t),
        t,
        || {
            Some(soroban_sdk::Vec::from_slice(
                &s.env,
                &[pd(100 * REF, t), pd(LOW, t - 300)],
            ))
        },
        no_stored,
    );
    assert_eq!(d16, Some(pd(LOW, t - 300)));
    assert_eq!(n.last(), Some(pd(LINE, t - 300)));
}

#[test]
fn d17_pure_checks() {
    let env = Env::default();
    let asset = Asset::Other(symbol_short!("X"));
    let c = nav_cfg(&asset);
    assert_eq!(nav_line(&c, REF), Some(LINE));
    assert_eq!(nav_line(&c, 2 * REF), Some(LINE), "min(nav, ref)");
    assert_eq!(nav_line(&c, ONE / 2), Some(ONE / 2 * 97 / 100));
    assert_eq!(nav_line(&c, 0), None);
    let h =
        |v: &[(i128, u64)]| soroban_sdk::Vec::from_iter(&env, v.iter().map(|(p, t)| pd(*p, *t)));
    // Fail open with nothing reaching back or nothing in the span.
    assert!(fall_confirmed(
        &c,
        &h(&[(LOW, NOW), (REF, NOW - 300)]),
        NOW,
        LINE
    ));
    assert!(fall_confirmed(
        &c,
        &h(&[(REF, NOW - CONFIRM - 1)]),
        NOW,
        LINE
    ));
    // Exactly two thirds confirms; future and non-positive records are ignored.
    let mut v: std::vec::Vec<(i128, u64)> = (0..12u64)
        .map(|i| (if i < 8 { LOW } else { REF }, NOW - 300 * i))
        .collect();
    assert!(fall_confirmed(&c, &h(&v), NOW, LINE));
    v[7].0 = REF;
    assert!(!fall_confirmed(&c, &h(&v), NOW, LINE));
    v.push((LOW, NOW + 1));
    v.push((0, NOW - 1));
    assert!(!fall_confirmed(&c, &h(&v), NOW, LINE));
    // With the check off, check_price_nav is check_price and never reads the NAV.
    let off = guarded();
    let got = check_price_nav(&off, pd(LOW, NOW), NOW, no_history, no_stored, || {
        panic!("NAV read")
    });
    assert_eq!(
        got.map(|c| c.out),
        check_price(&off, pd(LOW, NOW), NOW, no_history, no_stored)
    );
    // Above the pre-check no NAV read either.
    let got = check_price_nav(&c, pd(LINE, NOW), NOW, no_history, no_stored, || {
        panic!("NAV read")
    });
    assert_eq!(
        got,
        Some(Checked {
            out: pd(LINE, NOW),
            held: None
        })
    );
    assert_eq!(rescale(105 * NAV_ONE / 100, 8, 14), Some(REF));
    assert_eq!(rescale(REF, 14, 8), Some(105 * NAV_ONE / 100));
    assert_eq!(rescale(i128::MAX, 0, 18), None);
}

#[test]
fn d17_never_lowers_an_answer_and_never_exceeds_ref_less_disagree_when_holding() {
    // Property: for random configs, histories and NAVs, the D17 answer is at
    // least the D16 answer; a held answer is at most ref × (1 − disagree),
    // below the cap; the cap bound is unchanged.
    let env = Env::default();
    let mut x: u64 = 0xD17_D17_D17;
    let mut next = move || {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        x
    };
    let asset = Asset::Other(symbol_short!("X"));
    let (mut held, mut passed) = (0u32, 0u32);
    for _ in 0..20_000u32 {
        let cap_bps = (next() % 2_000) as u32;
        let c = AssetConfig {
            ref_price: (next() % 1_000_000_000_000_000) as i128 + 1_000,
            cap_bps,
            hard_band_bps: cap_bps + (next() % 10_000) as u32,
            low_band_bps: (next() % 10_001) as u32,
            window_secs: if next() % 2 == 0 {
                0
            } else {
                next() % 7_200 + 1
            },
            max_age_secs: next() % 3_600 + 1,
            disagree_bps: (next() % 9_999 + 1) as u32,
            confirm_secs: next() % CONFIRM + 1,
            nav_max_age_secs: next() % 86_399 + 1,
            fallback_secs: 0,
            ..nav_cfg(&asset)
        };
        let r = c.ref_price;
        let price = |v: u64| r * ((v % 40_000) as i128 - 2_000) / 10_000;
        let latest = pd(price(next()), NOW - next() % (c.max_age_secs + 30));
        let mut hist = std::vec![latest.clone()];
        for i in 1..(next() % 14) {
            hist.push(pd(price(next()), latest.timestamp.saturating_sub(300 * i)));
        }
        let navp = pd(
            price(next()) * (next() % 3) as i128,
            NOW - next() % (c.nav_max_age_secs + 100),
        );
        let stored = pd(price(next()), NOW - next() % 90_000);
        let h = soroban_sdk::Vec::from_slice(&env, &hist);
        let d16 = check_price(
            &c,
            latest.clone(),
            NOW,
            || Some(h.clone()),
            || Some(stored.clone()),
        );
        let d17 = check_price_nav(
            &c,
            latest.clone(),
            NOW,
            || Some(h.clone()),
            || Some(stored.clone()),
            || Some(navp.clone()),
        );
        assert_eq!(d16.is_some(), d17.is_some());
        let (Some(a), Some(b)) = (d16, d17) else {
            continue;
        };
        assert!(b.out.price >= a.price, "{c:?} {latest:?}");
        assert_eq!(b.out.timestamp, a.timestamp);
        assert!(b.out.price <= cap_price(&c).unwrap());
        match b.held {
            Some((before, _)) => {
                held += 1;
                assert_eq!(before, a);
                assert!(b.out.price * BPS_I <= r * (BPS_I - c.disagree_bps as i128));
            }
            None => {
                passed += 1;
                assert_eq!(b.out, a);
            }
        }
    }
    assert!(held > 100 && passed > 100, "{held} {passed}");
}

const BPS_I: i128 = 10_000;

// -------------------------------------------------------------------------
// Parity vectors for the TypeScript mirror (packages/simulator)
// -------------------------------------------------------------------------

// -------------------------------------------------------------------------
// D19: standby from the last good price and the NAV while the source is out
// -------------------------------------------------------------------------

const FALLBACK: u64 = 21_600;

fn standby_cfg(asset: &Asset) -> AssetConfig {
    AssetConfig {
        fallback_secs: FALLBACK,
        ..nav_cfg(asset)
    }
}

/// NAV at `nav` (14-decimal units) written at `ts`, in the feed's 8 decimals.
fn nav14(n: &NavSetup, nav: i128, ts: u64) {
    n.nav_price(nav / 1_000_000, ts);
}

/// A fresh source record at the ref, poked (the keeper stores it), then
/// the source goes quiet and the ledger moves `later` seconds on.
fn poked_then_out(n: &NavSetup, later: u64) {
    n.s.source_price(&n.s.ustry, REF, NOW);
    assert_eq!(n.s.adapter.poke(&n.s.ustry), Some(pd(REF, NOW)));
    n.s.env.ledger().set_timestamp(NOW + later);
}

#[test]
fn d19_a_source_outage_is_bridged_by_the_last_good_price_and_the_nav() {
    let n = nav_setup_with(standby_cfg);
    poked_then_out(&n, 7_200);
    nav14(&n, REF, NOW + 7_000);
    // Stale source (older than max_age): the stored price, with its own timestamp.
    assert_eq!(n.last(), Some(pd(REF, NOW)));
    assert_eq!(
        n.s.env.events().all(),
        [PriceStandby {
            asset: n.s.ustry.clone(),
            answered: REF,
            last_good: REF,
            nav: REF,
            timestamp: NOW,
        }
        .to_xdr(&n.s.env, &n.s.adapter.address)]
    );
    // Before D19 (and with the standby off) the same outage is `None` (D3).
    let off = nav_setup();
    poked_then_out(&off, 7_200);
    nav14(&off, REF, NOW + 7_000);
    assert_eq!(off.last(), None);
}

#[test]
fn d19_the_nav_alone_never_decides() {
    let n = nav_setup_with(standby_cfg);
    poked_then_out(&n, 3_600);
    // A pumped NAV cannot lift the answer above the last source price.
    nav14(&n, 2 * REF, NOW + 3_000);
    assert_eq!(n.last(), Some(pd(REF, NOW)));
    // A slightly lower NAV (within disagree) is taken: 1.03.
    let lower = 103 * ONE / 100;
    nav14(&n, lower, NOW + 3_100);
    assert_eq!(n.last(), Some(pd(lower, NOW)));
    // A NAV that disagrees by more than disagree (3 %) gives `None`: no
    // answer rather than one the NAV made alone.
    nav14(&n, 90 * ONE / 100, NOW + 3_200);
    assert_eq!(n.last(), None);
    // A stale NAV gives `None`.
    let stale = nav_setup_with(standby_cfg);
    nav14(&stale, REF, NOW - NAV_AGE);
    poked_then_out(&stale, 3_600);
    assert_eq!(stale.last(), None);
}

#[test]
fn d19_the_standby_ends_after_fallback_secs_and_needs_a_keeper() {
    let n = nav_setup_with(standby_cfg);
    poked_then_out(&n, FALLBACK);
    nav14(&n, REF, NOW + FALLBACK - 1);
    assert_eq!(n.last(), Some(pd(REF, NOW)));
    n.s.env.ledger().set_timestamp(NOW + FALLBACK + 1);
    assert_eq!(n.last(), None, "outage longer than fallback_secs: D3 again");
    // Nothing stored (no keeper): nothing to bridge with.
    let k = nav_setup_with(standby_cfg);
    k.s.source_price(&k.s.ustry, REF, NOW);
    k.s.env.ledger().set_timestamp(NOW + 3_600);
    nav14(&k, REF, NOW + 3_500);
    assert_eq!(k.last(), None);
    // `poke` stores nothing from a standby answer.
    assert_eq!(k.s.adapter.poke(&k.s.ustry), None);
    assert_eq!(k.s.adapter.last_good_price(&k.s.ustry), None);
}

#[test]
fn d19_a_stored_fall_is_held_at_the_nav_line_as_in_d17() {
    // A pushed-down record the keeper stored before the source went out is
    // not answered below the NAV line: the NAV holds it at min(nav, ref) × 0.97.
    let n = nav_setup_with(standby_cfg);
    let pushed = 101 * ONE / 100;
    n.s.source_price(&n.s.ustry, pushed, NOW);
    n.s.adapter.poke(&n.s.ustry);
    n.s.env.ledger().set_timestamp(NOW + 3_600);
    nav14(&n, REF, NOW + 3_000);
    assert_eq!(n.last(), Some(pd(LINE, NOW)));
}

#[test]
fn d19_nav_off_ends_the_standby_and_the_config_is_checked() {
    let n = nav_setup_with(standby_cfg);
    poked_then_out(&n, 3_600);
    nav14(&n, REF, NOW + 3_000);
    assert!(n.last().is_some());
    n.s.adapter.nav_off(&n.s.guardian, &n.s.ustry);
    assert_eq!(
        n.s.adapter.asset_config(&n.s.ustry).unwrap().fallback_secs,
        0
    );
    assert_eq!(n.last(), None);
    // fallback_secs needs a NAV feed and must stay under Blend's 24 h.
    let other = Asset::Other(symbol_short!("OTH"));
    let bad = AssetConfig {
        fallback_secs: 60,
        ..guarded()
    };
    assert_eq!(
        n.s.adapter.try_set_asset_config(&other, &bad),
        Err(Ok(AdapterError::InvalidConfig.into()))
    );
    let too_long = AssetConfig {
        fallback_secs: BLEND_MAX_PRICE_AGE_SECS,
        ..nav_cfg(&other)
    };
    assert_eq!(
        n.s.adapter.try_set_asset_config(&other, &too_long),
        Err(Ok(AdapterError::InvalidConfig.into()))
    );
}

#[test]
fn d19_property_the_standby_stays_between_the_nav_line_and_the_cap() {
    let mut seed: u64 = 0x0D19_5AFE;
    let mut next = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    let env = Env::default();
    let asset = Asset::Other(symbol_short!("X"));
    let mut answered = 0;
    for _ in 0..4_000 {
        let r = (next() % (10 * ONE as u64)) as i128 + 1;
        let cfg = AssetConfig {
            ref_price: r,
            cap_bps: (next() % 500) as u32,
            hard_band_bps: 500 + (next() % 5_000) as u32,
            low_band_bps: (next() % 10_001) as u32,
            disagree_bps: 1 + (next() % 9_998) as u32,
            fallback_secs: next() % 86_399,
            ..nav_cfg(&asset)
        };
        let now = NOW;
        let st = pd(
            (next() % (3 * r as u64)) as i128 - r / 10,
            now - next() % 90_000,
        );
        let nv = pd(
            (next() % (3 * r as u64)) as i128 - r / 10,
            now - next() % 90_000,
        );
        let Some((out, nav)) = standby_price(&cfg, Some(st.clone()), now, || Some(nv.clone()))
        else {
            continue;
        };
        answered += 1;
        let _ = &env;
        assert_eq!(nav, nv.price);
        assert_eq!(out.timestamp, st.timestamp);
        assert!(now - st.timestamp <= cfg.fallback_secs);
        // Never above the cap, never above the stored price unless held at the line.
        let cap = cap_price(&cfg).unwrap();
        let line = nav_line(&cfg, nv.price).unwrap();
        assert!(out.price <= cap);
        assert!(out.price <= st.price || out.price == line);
        // Never more than `disagree` below min(stored, ref).
        let anchor = st.price.min(r);
        assert!(out.price * BPS >= anchor * (BPS - cfg.disagree_bps as i128) - BPS);
        assert!(out.price > 0);
    }
    assert!(
        answered > 100,
        "the property test exercises answers ({answered})"
    );
}

/// The simulator re-implements the adapter in TypeScript. This test computes
/// the adapter's answers for a fixed set of inputs — through the pure check
/// functions and through the deployed contract (`lastprice`,
/// `set_asset_config`) — and compares them with the committed fixture that the
/// TypeScript tests replay. `AEGIS_WRITE_VECTORS=1 cargo test` rewrites it.
mod parity {
    use super::*;
    use std::{format, string::String, vec::Vec};

    const FIXTURE: &str = "../../packages/simulator/test/fixtures/adapter-vectors.json";

    fn cfg_json(c: &AssetConfig) -> String {
        format!(
            "{{\"mode\":\"{}\",\"refPrice\":\"{}\",\"capBps\":{},\"hardBandBps\":{},\"lowBandBps\":{},\"windowSecs\":\"{}\",\"maxAgeSecs\":\"{}\",\"maxRefStepBps\":{},\"minRefIntervalSecs\":\"{}\",\"navCheck\":{}}}",
            match c.mode {
                PriceMode::Guarded => "Guarded",
                PriceMode::Fixed => "Fixed",
            },
            c.ref_price,
            c.cap_bps,
            c.hard_band_bps,
            c.low_band_bps,
            c.window_secs,
            c.max_age_secs,
            c.max_ref_step_bps,
            c.min_ref_interval_secs,
            match c.nav_asset {
                NavAsset::Off => String::from("null"),
                NavAsset::Feed(_) => format!(
                    "{{\"disagreeBps\":{},\"confirmSecs\":\"{}\",\"navMaxAgeSecs\":\"{}\",\"fallbackSecs\":\"{}\"}}",
                    c.disagree_bps, c.confirm_secs, c.nav_max_age_secs, c.fallback_secs
                ),
            }
        )
    }

    fn hist_json(h: &[PriceData]) -> String {
        let items: Vec<String> = h.iter().map(|p| pd_json(&Some(p.clone()))).collect();
        format!("[{}]", items.join(","))
    }

    fn xorshift(seed: u64) -> impl FnMut() -> u64 {
        let mut x = seed;
        move || {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x
        }
    }

    fn window_configs() -> Vec<AssetConfig> {
        std::vec![
            windowed(),
            AssetConfig {
                window_secs: 600,
                ..windowed()
            },
            AssetConfig {
                low_band_bps: 10_000,
                ..windowed()
            }, // no lower band
            AssetConfig {
                low_band_bps: 0,
                ..windowed()
            }, // lower band at ref
            AssetConfig {
                cap_bps: 5_000,
                ..windowed()
            }, // cap = band
        ]
    }

    /// Source histories as (price, age) pairs, oldest first. Each vector
    /// writes one, then the latest record at age 0.
    fn window_histories() -> Vec<Vec<(i128, u64)>> {
        std::vec![
            std::vec![],
            std::vec![(REF, 300)],
            std::vec![(REF, WINDOW + 400)],
            std::vec![(REF, WINDOW + 400), (11 * ONE / 10, 1_200), (REF - 7, 600)],
            std::vec![(2 * ONE, 900), (ONE / 2, 600)],
            std::vec![(REF, 3_000), (2 * ONE, 600)],
            std::vec![(11 * ONE / 10, 300)],
            std::vec![(0, 300), (-1, 200)],
            (0..13).map(|i| (REF + i, 3_500 - i as u64 * 250)).collect(),
        ]
    }

    fn window_latest() -> Vec<i128> {
        std::vec![100 * REF, BAND + 1, BAND, FLOOR - 1, FLOOR, ONE / 2, REF, 0]
    }

    /// Pure `check_price` with random windowed configs and histories.
    fn random_window_vectors() -> Vec<(AssetConfig, PriceData, Vec<PriceData>)> {
        let mut next = xorshift(0x0DDB_A11C_AFE5_7A7E);
        let mut out = Vec::new();
        for _ in 0..1_500u32 {
            let cap_bps = (next() % 3_000) as u32;
            let window_secs = next() % 7_200 + 1;
            let config = AssetConfig {
                mode: PriceMode::Guarded,
                ref_price: (next() % 1_000_000_000_000_000) as i128 + 1,
                cap_bps,
                hard_band_bps: cap_bps + (next() % 10_000) as u32,
                low_band_bps: (next() % 10_001) as u32,
                window_secs,
                max_age_secs: next() % 3_600 + 1,
                max_ref_step_bps: 0,
                min_ref_interval_secs: REF_INTERVAL,
                nav_asset: NavAsset::Off,
                disagree_bps: 0,
                confirm_secs: 0,
                nav_max_age_secs: 0,
                fallback_secs: 0,
            };
            let price = |r: u64, refp: i128| refp * ((r % 30_000) as i128 - 2_000) / 10_000;
            let latest = PriceData {
                price: price(next(), config.ref_price),
                timestamp: NOW - next() % (config.max_age_secs + 60),
            };
            // Up to 14 records newest first, as a source returns them; the
            // contract reads at most MAX_WINDOW_RECORDS.
            let n = (next() % 15) as usize;
            let mut ts = NOW + 120;
            let mut history = Vec::new();
            for _ in 0..n {
                ts -= next() % 900 + 1;
                history.push(PriceData {
                    price: price(next(), config.ref_price),
                    timestamp: ts,
                });
            }
            history.truncate(MAX_WINDOW_RECORDS as usize);
            out.push((config, latest, history));
        }
        out
    }

    fn to_soroban(env: &Env, h: &[PriceData]) -> soroban_sdk::Vec<PriceData> {
        let mut v = soroban_sdk::Vec::new(env);
        for p in h {
            v.push_back(p.clone());
        }
        v
    }

    fn pd_json(p: &Option<PriceData>) -> String {
        match p {
            None => String::from("null"),
            Some(p) => format!(
                "{{\"price\":\"{}\",\"timestamp\":\"{}\"}}",
                p.price, p.timestamp
            ),
        }
    }

    fn named_configs() -> Vec<AssetConfig> {
        let largest_ref = i128::MAX / (BPS_I128 + 5_000);
        std::vec![
            guarded(),
            AssetConfig {
                hard_band_bps: 1_000_000,
                ..guarded()
            }, // the brief's wide band
            AssetConfig {
                cap_bps: 0,
                hard_band_bps: 0,
                ..guarded()
            },
            AssetConfig {
                cap_bps: 5_000,
                ..guarded()
            }, // cap = band
            AssetConfig {
                ref_price: 1,
                ..guarded()
            },
            AssetConfig {
                ref_price: largest_ref,
                ..guarded()
            }, // band limit at the i128 edge
            AssetConfig {
                ref_price: 107_980_193_809_335,
                cap_bps: 200,
                hard_band_bps: 2_000,
                ..guarded()
            }, // USTRY report
        ]
    }

    fn named_prices(c: &AssetConfig) -> Vec<i128> {
        let cap = cap_price(c).unwrap();
        let band = (c.ref_price * (BPS_I128 + c.hard_band_bps as i128)) / BPS_I128;
        std::vec![
            i128::MIN,
            -1,
            0,
            1,
            c.ref_price,
            cap - 1,
            cap,
            cap + 1,
            band,
            band + 1,
            c.ref_price.saturating_mul(100),
            i128::MAX / BPS_I128,
            i128::MAX / BPS_I128 + 1,
            i128::MAX,
        ]
    }

    /// Timestamps in increasing order (the mock only accepts increasing ones per asset).
    fn named_times(c: &AssetConfig) -> Vec<u64> {
        std::vec![
            0,
            NOW - c.max_age_secs - 1,
            NOW - c.max_age_secs,
            NOW,
            NOW + 1
        ]
    }

    fn random_vectors() -> Vec<(AssetConfig, i128, u64)> {
        let mut next = xorshift(0xA5A5_5A5A_DEAD_BEEF);
        let mut out = Vec::new();
        for i in 0..2_000u32 {
            let cap_bps = (next() % 5_000) as u32;
            let config = AssetConfig {
                mode: PriceMode::Guarded,
                ref_price: (next() % 1_000_000_000_000_000) as i128 + 1,
                cap_bps,
                hard_band_bps: cap_bps + (next() % 50_000) as u32,
                low_band_bps: (next() % 10_001) as u32,
                window_secs: 0,
                max_age_secs: next() % 86_399 + 1,
                max_ref_step_bps: 0,
                min_ref_interval_secs: REF_INTERVAL,
                nav_asset: NavAsset::Off,
                disagree_bps: 0,
                confirm_secs: 0,
                nav_max_age_secs: 0,
                fallback_secs: 0,
            };
            let price = if i.is_multiple_of(10) {
                ((next() as i128) << 64 | next() as i128)
                    .wrapping_mul(if next().is_multiple_of(2) { 1 } else { -1 })
            } else {
                config.ref_price * ((next() % 35_000) as i128 - 5_000) / 10_000
            };
            let ts = if i.is_multiple_of(50) {
                NOW + 1 + next() % 100
            } else {
                NOW - next() % (2 * config.max_age_secs + 1)
            };
            out.push((config, price, ts));
        }
        out
    }

    fn validate_cases() -> Vec<AssetConfig> {
        let mut v = std::vec![
            guarded(),
            fixed_one(),
            AssetConfig {
                ref_price: 0,
                ..guarded()
            },
            AssetConfig {
                ref_price: -1,
                ..guarded()
            },
            AssetConfig {
                cap_bps: 5_001,
                ..guarded()
            },
            AssetConfig {
                cap_bps: 5_000,
                ..guarded()
            },
            AssetConfig {
                max_age_secs: 0,
                ..guarded()
            },
            AssetConfig {
                max_age_secs: BLEND_MAX_PRICE_AGE_SECS - 1,
                ..guarded()
            },
            AssetConfig {
                max_age_secs: BLEND_MAX_PRICE_AGE_SECS,
                ..guarded()
            },
            AssetConfig {
                ref_price: i128::MAX,
                ..guarded()
            },
            AssetConfig {
                ref_price: i128::MAX / (BPS_I128 + 5_000),
                ..guarded()
            },
            AssetConfig {
                ref_price: i128::MAX / (BPS_I128 + 5_000) + 1,
                ..guarded()
            },
            AssetConfig {
                hard_band_bps: u32::MAX,
                cap_bps: 0,
                ..guarded()
            },
            AssetConfig {
                cap_bps: 1,
                ..fixed_one()
            },
            AssetConfig {
                hard_band_bps: 1,
                ..fixed_one()
            },
            AssetConfig {
                max_age_secs: 60,
                ..fixed_one()
            },
            AssetConfig {
                ref_price: 0,
                ..fixed_one()
            },
            AssetConfig {
                ref_price: i128::MAX,
                ..fixed_one()
            },
        ];
        let mut x: u64 = 0x1234_5678_9ABC_DEF1;
        for _ in 0..200 {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            let a = x;
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            let fixed = a.is_multiple_of(7);
            v.push(AssetConfig {
                mode: if fixed {
                    PriceMode::Fixed
                } else {
                    PriceMode::Guarded
                },
                ref_price: ((a as i128) << 40) - (1 << 40) * ((x % 3) as i128),
                cap_bps: if fixed && a.is_multiple_of(2) {
                    0
                } else {
                    (x % 20_000) as u32
                },
                hard_band_bps: if fixed && a.is_multiple_of(2) {
                    0
                } else {
                    ((x >> 20) % 20_000) as u32
                },
                low_band_bps: ((x >> 8) % 10_500) as u32 * (!fixed || a.is_multiple_of(5)) as u32,
                window_secs: ((a >> 11) % 90_000) * (!fixed || a.is_multiple_of(3)) as u64,
                max_age_secs: if fixed && a.is_multiple_of(2) {
                    0
                } else {
                    (a >> 3) % 100_000
                },
                max_ref_step_bps: ((x >> 30) % 1_200) as u32,
                min_ref_interval_secs: (x >> 40) % 7_200,
                nav_asset: NavAsset::Off,
                disagree_bps: 0,
                confirm_secs: 0,
                nav_max_age_secs: 0,
                fallback_secs: 0,
            });
        }
        v
    }

    fn generate() -> String {
        let mut check = Vec::new();
        for c in named_configs() {
            for p in named_prices(&c) {
                for t in named_times(&c) {
                    check.push((c.clone(), p, t));
                }
            }
        }
        check.extend(random_vectors());
        let check_json: Vec<String> = check
            .iter()
            .map(|(c, p, t)| {
                format!(
                    "{{\"config\":{},\"source\":{},\"now\":\"{}\",\"result\":{}}}",
                    cfg_json(c),
                    pd_json(&Some(pd(*p, *t))),
                    NOW,
                    pd_json(&check_price(c, pd(*p, *t), NOW, no_history, no_stored))
                )
            })
            .collect();

        // lastprice through the contract: one adapter per config, one asset per price.
        let mut last = Vec::new();
        let mut configs = named_configs();
        configs.push(fixed_one());
        for c in configs {
            let s = setup();
            for p in named_prices(&c) {
                let asset = Asset::Stellar(Address::generate(&s.env));
                s.adapter.set_asset_config(&asset, &c);
                assert_eq!(
                    s.last(&asset),
                    check_none_or_fixed(&c),
                    "no source price yet"
                );
                last.push(format!(
                    "{{\"config\":{},\"source\":null,\"now\":\"{}\",\"result\":{}}}",
                    cfg_json(&c),
                    NOW,
                    pd_json(&s.last(&asset))
                ));
                for t in named_times(&c) {
                    s.source_price(&asset, p, t);
                    let got = s.last(&asset);
                    if c.mode == PriceMode::Guarded {
                        assert_eq!(
                            got,
                            check_price(&c, pd(p, t), NOW, no_history, no_stored),
                            "contract == pure check"
                        );
                    }
                    last.push(format!(
                        "{{\"config\":{},\"source\":{},\"now\":\"{}\",\"result\":{}}}",
                        cfg_json(&c),
                        pd_json(&Some(pd(p, t))),
                        NOW,
                        pd_json(&got)
                    ));
                }
            }
            // An asset without a config.
            let other = Asset::Stellar(Address::generate(&s.env));
            s.source_price(&other, ONE, NOW);
            last.push(format!(
                "{{\"config\":null,\"source\":{},\"now\":\"{}\",\"result\":{}}}",
                pd_json(&Some(pd(ONE, NOW))),
                NOW,
                pd_json(&s.last(&other))
            ));
        }

        // The confirmation window through the contract: the mock's own history.
        let mut window = Vec::new();
        for c in window_configs() {
            for h in window_histories() {
                let s = setup();
                for latest in window_latest() {
                    let asset = Asset::Stellar(Address::generate(&s.env));
                    s.adapter.set_asset_config(&asset, &c);
                    for (price, age) in &h {
                        s.source_price(&asset, *price, NOW - age);
                    }
                    s.source_price(&asset, latest, NOW);
                    let got = s.last(&asset);
                    let records = s
                        .mock
                        .prices(&to_mock(&asset), &MAX_WINDOW_RECORDS)
                        .unwrap();
                    let history: Vec<PriceData> =
                        records.iter().map(|r| pd(r.price, r.timestamp)).collect();
                    let soroban_history = to_soroban(&s.env, &history);
                    assert_eq!(
                        got,
                        check_price(
                            &c,
                            pd(latest, NOW),
                            NOW,
                            || Some(soroban_history),
                            no_stored
                        ),
                        "contract == pure check"
                    );
                    window.push(format!(
                        "{{\"config\":{},\"source\":{},\"history\":{},\"now\":\"{}\",\"result\":{}}}",
                        cfg_json(&c),
                        pd_json(&Some(pd(latest, NOW))),
                        hist_json(&history),
                        NOW,
                        pd_json(&got)
                    ));
                }
            }
        }
        let env = Env::default();
        for (c, latest, history) in random_window_vectors() {
            let h = to_soroban(&env, &history);
            let got = check_price(&c, latest.clone(), NOW, || Some(h), no_stored);
            window.push(format!(
                "{{\"config\":{},\"source\":{},\"history\":{},\"now\":\"{}\",\"result\":{}}}",
                cfg_json(&c),
                pd_json(&Some(latest)),
                hist_json(&history),
                NOW,
                pd_json(&got)
            ));
        }

        // The stored last good price (D15) next to the window: random stored
        // records (old, too old for Blend, in the future, above the band).
        let mut stored = Vec::new();
        let mut rnd = xorshift(0x570D_ED15);
        for (c, latest, history) in random_window_vectors() {
            let price = c.ref_price * ((rnd() % 400) as i128) / 100 - c.ref_price / 4;
            let ts = match rnd() % 10 {
                0 => NOW + 1 + rnd() % 100,
                1 => NOW - BLEND_MAX_PRICE_AGE_SECS - rnd() % 100,
                _ => NOW - rnd() % (BLEND_MAX_PRICE_AGE_SECS + 1),
            };
            let st = pd(price, ts);
            let h = to_soroban(&env, &history);
            let got = check_price(&c, latest.clone(), NOW, || Some(h), || Some(st.clone()));
            stored.push(format!(
                "{{\"config\":{},\"source\":{},\"history\":{},\"stored\":{},\"now\":\"{}\",\"result\":{}}}",
                cfg_json(&c),
                pd_json(&Some(latest)),
                hist_json(&history),
                pd_json(&Some(st)),
                NOW,
                pd_json(&got)
            ));
        }

        // What `poke` stores (D16): fresh, at or below the hard band, clamped.
        let mut storable_json = Vec::new();
        for (c, p, t) in check
            .iter()
            .filter(|(c, _, _)| c.mode == PriceMode::Guarded)
        {
            storable_json.push(format!(
                "{{\"config\":{},\"source\":{},\"now\":\"{}\",\"result\":{}}}",
                cfg_json(c),
                pd_json(&Some(pd(*p, *t))),
                NOW,
                pd_json(&crate::storable(c, &pd(*p, *t), NOW))
            ));
        }

        // Downward ref moves against a fresh source price (D16).
        let mut covers = Vec::new();
        let mut rnd = xorshift(0xC0FE_D016);
        for c in named_configs() {
            for _ in 0..20 {
                let new_ref = 1 + (c.ref_price * ((rnd() % 200) as i128)) / 100;
                let p_src = 1 + (c.ref_price * ((rnd() % 200) as i128)) / 100;
                covers.push(format!(
                    "{{\"config\":{},\"newRef\":\"{}\",\"source\":\"{}\",\"allowed\":{}}}",
                    cfg_json(&c),
                    new_ref,
                    p_src,
                    crate::ref_covers_source(&c, new_ref, p_src)
                ));
            }
        }

        // Stateful sequences through the contract (D15, D16): source writes,
        // reads and pokes over time, with the stored price after each step.
        let mut sequences = Vec::new();
        let mut rnd = xorshift(0x5E0_0D16);
        for c in [guarded(), windowed()] {
            for _ in 0..12 {
                let s = setup();
                let asset = Asset::Stellar(Address::generate(&s.env));
                s.adapter.set_asset_config(&asset, &c);
                let mut t = NOW;
                let mut last_ts = 0u64;
                let mut steps = Vec::new();
                for _ in 0..30 {
                    t += 1 + rnd() % 900;
                    s.env.ledger().set_timestamp(t);
                    let candidate = t - rnd() % 600;
                    let wrote = if rnd().is_multiple_of(4) || candidate <= last_ts {
                        None
                    } else {
                        let price = match rnd() % 5 {
                            0 => 100 * c.ref_price,
                            1 => c.ref_price / 2,
                            _ => c.ref_price * (60 + (rnd() % 100) as i128) / 100,
                        };
                        let ts = candidate;
                        last_ts = ts;
                        s.source_price(&asset, price, ts);
                        Some(pd(price, ts))
                    };
                    let poke = rnd().is_multiple_of(3);
                    let result = if poke {
                        s.adapter.poke(&asset)
                    } else {
                        s.last(&asset)
                    };
                    let history: Vec<PriceData> = s
                        .mock
                        .prices(&to_mock(&asset), &MAX_WINDOW_RECORDS)
                        .map(|r| r.iter().map(|x| pd(x.price, x.timestamp)).collect())
                        .unwrap_or_default();
                    let latest = s
                        .mock
                        .lastprice(&to_mock(&asset))
                        .map(|x| pd(x.price, x.timestamp));
                    steps.push(format!(
                        "{{\"now\":\"{}\",\"wrote\":{},\"latest\":{},\"history\":{},\"op\":\"{}\",\"result\":{},\"stored\":{}}}",
                        t,
                        pd_json(&wrote),
                        pd_json(&latest),
                        hist_json(&history),
                        if poke { "poke" } else { "read" },
                        pd_json(&result),
                        pd_json(&s.adapter.last_good_price(&asset))
                    ));
                }
                sequences.push(format!(
                    "{{\"config\":{},\"steps\":[{}]}}",
                    cfg_json(&c),
                    steps.join(",")
                ));
            }
        }

        // D17: the NAV check, pure, over random configs, histories, stored
        // records and NAVs (the property test checks the same generator).
        let mut nav = Vec::new();
        for (c, latest, history, st, navp) in random_nav_vectors() {
            let h = to_soroban(&env, &history);
            let got = check_price_nav(
                &c,
                latest.clone(),
                NOW,
                || Some(h),
                || Some(st.clone()),
                || navp.clone(),
            );
            nav.push(format!(
                "{{\"config\":{},\"source\":{},\"history\":{},\"stored\":{},\"nav\":{},\"now\":\"{}\",\"result\":{},\"held\":{}}}",
                cfg_json(&c),
                pd_json(&Some(latest)),
                hist_json(&history),
                pd_json(&Some(st)),
                pd_json(&navp),
                NOW,
                pd_json(&got.as_ref().map(|g| g.out.clone())),
                got.and_then(|g| g.held).is_some()
            ));
        }
        // And through the contract: the mock's history and an 8-decimal NAV.
        let mut rnd = xorshift(0xD17_C0DE);
        for _ in 0..60 {
            let n = nav_setup();
            let c = nav_cfg(&n.s.ustry);
            let navp = 90 + (rnd() % 30) as i128;
            n.nav_price(navp * NAV_ONE / 100, NOW - rnd() % 50_000);
            let mut prices: std::vec::Vec<i128> = (0..9 + rnd() % 4)
                .map(|_| {
                    if rnd().is_multiple_of(3) {
                        REF * (40 + (rnd() % 50) as i128) / 100
                    } else {
                        REF * (95 + (rnd() % 10) as i128) / 100
                    }
                })
                .collect();
            prices.push(REF * (40 + (rnd() % 70) as i128) / 100);
            n.feed(NOW, &prices);
            let got = n.last();
            let history: Vec<PriceData> =
                n.s.mock
                    .prices(&to_mock(&n.s.ustry), &MAX_WINDOW_RECORDS)
                    .unwrap()
                    .iter()
                    .map(|r| pd(r.price, r.timestamp))
                    .collect();
            let navd = n.s.adapter.nav_price(&n.s.ustry).or_else(|| {
                n.nav
                    .lastprice(&to_mock(&n.s.ustry))
                    .map(|r| pd(r.price * 1_000_000, r.timestamp))
            });
            let latest = history[0].clone();
            let h = to_soroban(&n.s.env, &history);
            let pure = check_price_nav(
                &c,
                latest.clone(),
                NOW,
                || Some(h),
                no_stored,
                || navd.clone(),
            );
            assert_eq!(
                got,
                pure.as_ref().map(|g| g.out.clone()),
                "contract == pure check"
            );
            nav.push(format!(
                "{{\"config\":{},\"source\":{},\"history\":{},\"stored\":null,\"nav\":{},\"now\":\"{}\",\"result\":{},\"held\":{}}}",
                cfg_json(&c),
                pd_json(&Some(latest)),
                hist_json(&history),
                pd_json(&navd),
                NOW,
                pd_json(&got),
                pure.and_then(|g| g.held).is_some()
            ));
        }

        // D19: the standby, pure, over random configs, stored prices and NAVs.
        let mut standby = Vec::new();
        let mut next = xorshift(0x0D19_5AFE);
        let x = Asset::Other(symbol_short!("X"));
        for _ in 0..1_500u32 {
            let cap_bps = (next() % 2_000) as u32;
            let c = AssetConfig {
                ref_price: (next() % 1_000_000_000_000_000) as i128 + 1_000,
                cap_bps,
                hard_band_bps: cap_bps + (next() % 10_000) as u32,
                low_band_bps: (next() % 10_001) as u32,
                disagree_bps: (next() % 2_000 + 1) as u32,
                nav_max_age_secs: next() % 86_399 + 1,
                fallback_secs: if next().is_multiple_of(5) {
                    0
                } else {
                    next() % 86_399
                },
                ..nav_cfg(&x)
            };
            let r = c.ref_price;
            let st = if next().is_multiple_of(8) {
                None
            } else {
                Some(pd(
                    r * ((next() % 30_000) as i128 - 1_000) / 10_000,
                    NOW + 5 - next() % 90_000,
                ))
            };
            let navp = if next().is_multiple_of(8) {
                None
            } else {
                Some(pd(
                    r * ((next() % 20_000) as i128 - 500) / 10_000,
                    NOW + 5 - next() % 90_000,
                ))
            };
            let got = standby_price(&c, st.clone(), NOW, || navp.clone());
            standby.push(format!(
                "{{\"config\":{},\"stored\":{},\"nav\":{},\"now\":\"{}\",\"result\":{}}}",
                cfg_json(&c),
                pd_json(&st),
                pd_json(&navp),
                NOW,
                pd_json(&got.map(|(o, _)| o))
            ));
        }
        // And through the contract: poke, source out, 8-decimal NAV.
        let mut rnd = xorshift(0xD19_C0DE);
        for _ in 0..40 {
            let n = nav_setup_with(standby_cfg);
            let c = standby_cfg(&n.s.ustry);
            let stored_price = REF * (80 + (rnd() % 30) as i128) / 100;
            n.s.source_price(&n.s.ustry, stored_price, NOW);
            n.s.adapter.poke(&n.s.ustry);
            let later = 1_000 + rnd() % (FALLBACK + 2_000);
            n.s.env.ledger().set_timestamp(NOW + later);
            let navp = 85 + (rnd() % 40) as i128;
            n.nav_price(navp * NAV_ONE / 100, NOW + later - rnd() % 50_000);
            let got = n.last();
            let st = n.s.adapter.last_good_price(&n.s.ustry);
            let navd = n
                .nav
                .lastprice(&to_mock(&n.s.ustry))
                .map(|r| pd(r.price * 1_000_000, r.timestamp));
            let pure = standby_price(&c, st.clone(), NOW + later, || navd.clone()).map(|(o, _)| o);
            assert_eq!(got, pure, "contract == pure standby");
            standby.push(format!(
                "{{\"config\":{},\"stored\":{},\"nav\":{},\"now\":\"{}\",\"result\":{}}}",
                cfg_json(&c),
                pd_json(&st),
                pd_json(&navd),
                NOW + later,
                pd_json(&got)
            ));
        }

        // validate through set_asset_config: a new asset per case, a new
        // adapter before the asset limit.
        let mut s = setup();
        let valid: Vec<String> = validate_cases()
            .iter()
            .map(|c| {
                if s.adapter.assets().len() >= MAX_ASSETS {
                    s = setup();
                }
                let asset = Asset::Stellar(Address::generate(&s.env));
                let ok = match s.adapter.try_set_asset_config(&asset, c) {
                    Ok(_) => true,
                    Err(Ok(e)) => {
                        assert_eq!(e, AdapterError::InvalidConfig.into());
                        false
                    }
                    Err(Err(e)) => panic!("{e:?}"),
                };
                format!("{{\"config\":{},\"valid\":{}}}", cfg_json(c), ok)
            })
            .collect();

        format!(
            "{{\n\"generatedBy\":\"contracts/aegis-adapter/src/test.rs parity::adapter_vectors_match_the_fixture\",\n\"checkPrice\":[\n{}\n],\n\"lastprice\":[\n{}\n],\n\"window\":[\n{}\n],\n\"stored\":[\n{}\n],\n\"storable\":[\n{}\n],\n\"refCovers\":[\n{}\n],\n\"sequences\":[\n{}\n],\n\"nav\":[\n{}\n],\n\"standby\":[\n{}\n],\n\"validate\":[\n{}\n]\n}}\n",
            check_json.join(",\n"),
            last.join(",\n"),
            window.join(",\n"),
            stored.join(",\n"),
            storable_json.join(",\n"),
            covers.join(",\n"),
            sequences.join(",\n"),
            nav.join(",\n"),
            standby.join(",\n"),
            valid.join(",\n")
        )
    }

    type NavVector = (
        AssetConfig,
        PriceData,
        Vec<PriceData>,
        PriceData,
        Option<PriceData>,
    );

    fn random_nav_vectors() -> Vec<NavVector> {
        let mut next = xorshift(0x0D17_FEED);
        let asset = Asset::Other(symbol_short!("X"));
        let mut out = Vec::new();
        for _ in 0..1_500u32 {
            let cap_bps = (next() % 2_000) as u32;
            let c = AssetConfig {
                ref_price: (next() % 1_000_000_000_000_000) as i128 + 1_000,
                cap_bps,
                hard_band_bps: cap_bps + (next() % 10_000) as u32,
                low_band_bps: (next() % 10_001) as u32,
                window_secs: if next().is_multiple_of(2) {
                    0
                } else {
                    next() % 7_200 + 1
                },
                max_age_secs: next() % 3_600 + 1,
                disagree_bps: (next() % 2_000 + 1) as u32,
                confirm_secs: next() % CONFIRM + 1,
                nav_max_age_secs: next() % 86_399 + 1,
                fallback_secs: 0,
                ..nav_cfg(&asset)
            };
            let r = c.ref_price;
            let low_heavy = next().is_multiple_of(2);
            let price = |v: u64| {
                if low_heavy && v.is_multiple_of(3) {
                    r * ((v % 9_000) as i128 + 500) / 10_000
                } else {
                    r * ((v % 30_000) as i128 - 1_000) / 10_000
                }
            };
            let latest = pd(price(next()), NOW - next() % (c.max_age_secs + 30));
            let mut hist = std::vec![latest.clone()];
            for i in 1..(next() % 14) {
                hist.push(pd(price(next()), latest.timestamp.saturating_sub(300 * i)));
            }
            let navp = match next() % 6 {
                0 => None,
                _ => Some(pd(
                    r * ((next() % 15_000) as i128) / 10_000,
                    NOW + 5 - next() % (c.nav_max_age_secs + 200),
                )),
            };
            let st = pd(price(next()), NOW - next() % 90_000);
            out.push((c, latest, hist, st, navp));
        }
        out
    }

    fn check_none_or_fixed(c: &AssetConfig) -> Option<PriceData> {
        match c.mode {
            PriceMode::Fixed => Some(pd(c.ref_price, NOW)),
            PriceMode::Guarded => None,
        }
    }

    #[test]
    fn adapter_vectors_match_the_fixture() {
        let json = generate();
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(FIXTURE);
        if std::env::var("AEGIS_WRITE_VECTORS").is_ok() {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, &json).unwrap();
        }
        let committed = std::fs::read_to_string(&path)
            .unwrap_or_default()
            .replace("\r\n", "\n");
        assert!(
            committed == json,
            "{} is out of date with the contract: run `AEGIS_WRITE_VECTORS=1 cargo test` and the simulator tests",
            path.display()
        );
    }
}
