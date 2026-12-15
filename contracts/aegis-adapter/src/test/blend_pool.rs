//! The adapter behind the real Blend v2 pool.
//!
//! The other tests price a position with a hand-written copy of Blend's health
//! check (`blend_load_price`, `max_borrow`). Here the vendored pool wasm
//! (scripts/testnet/wasm/blend/pool.wasm, hash in SOURCES.md, the same file the
//! testnet pool runs) is the judge: a lender supplies USDC, a borrower supplies
//! USTRY as collateral and borrows, with the source price pushed. Without the
//! adapter the pool lends against the pushed price; with it the borrow stops at
//! `supply × cap price × c_factor` (the tests bracket it by 0.1 %, Blend's health check keeps a small buffer).

use super::{
    guarded, register_mock, to_mock, windowed, AegisAdapter, AegisAdapterClient, Asset,
    MockOracleClient, DECIMALS, NOW, ONE, REF,
};
use crate::AssetConfig;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::StellarAssetClient,
    vec, Address, Env, String, Vec,
};

#[allow(clippy::too_many_arguments)]
mod pool {
    soroban_sdk::contractimport!(file = "../../scripts/testnet/wasm/blend/pool.wasm");
}
use pool::{Client as PoolClient, Request, ReserveConfig};

mod backstop_types {
    soroban_sdk::contractimport!(file = "../../scripts/testnet/wasm/blend/backstop.wasm");
}

/// The pool only reads the backstop's size when its status is set (`pool_data`);
/// this stand-in answers a backstop far above any threshold. The real backstop
/// needs a comet LP token and an emitter, which this test has no use for.
const BIG: i128 = 10_000_000_000_000_000;

#[soroban_sdk::contract]
struct StubBackstop;

#[soroban_sdk::contractimpl]
impl StubBackstop {
    pub fn pool_data(_e: Env, _pool: Address) -> backstop_types::PoolBackstopData {
        backstop_types::PoolBackstopData {
            blnd: BIG,
            q4w_pct: 0,
            shares: BIG,
            tokens: BIG,
            usdc: BIG,
            token_spot_price: 10_000_000,
        }
    }
}

const REQ_SUPPLY: u32 = 0;
const REQ_SUPPLY_COLLATERAL: u32 = 2;
const REQ_BORROW: u32 = 4;
const SEVEN: i128 = 10_000_000;

const POOL_USDC: i128 = 2_000_000 * SEVEN;
const SUPPLIED: i128 = 13_003 * SEVEN; // the YieldBlox-size position of the other tests
const C_FACTOR: u32 = 8_000_000;

struct World {
    env: Env,
    pool: PoolClient<'static>,
    mock: MockOracleClient<'static>,
    adapter: Option<AegisAdapterClient<'static>>,
    ustry: Address,
    usdc: Address,
    borrower: Address,
}

impl World {
    fn req(&self, request_type: u32, address: &Address, amount: i128) -> Vec<Request> {
        vec![
            &self.env,
            Request {
                request_type,
                address: address.clone(),
                amount,
            },
        ]
    }

    /// Push the source's USTRY price to `multiple_of_ref / 100 × ref`, fresh.
    fn push(&self, hundredths: i128) {
        self.mock.set_price(
            &to_mock(&Asset::Stellar(self.ustry.clone())),
            &(REF * hundredths / 100),
            &NOW,
        );
    }

    fn borrow(&self, amount: i128) -> bool {
        let b = &self.borrower;
        let r = self
            .pool
            .try_submit(b, b, b, &self.req(REQ_BORROW, &self.usdc, amount));
        matches!(r, Ok(Ok(_)))
    }
}

fn reserve(
    c_factor: u32,
    l_factor: u32,
    util: u32,
    max_util: u32,
    supply_cap: i128,
) -> ReserveConfig {
    ReserveConfig {
        index: 0,
        decimals: 7,
        c_factor,
        l_factor,
        util,
        max_util,
        r_base: 100_000,
        r_one: 500_000,
        r_two: 5_000_000,
        r_three: 15_000_000,
        reactivity: 20,
        supply_cap,
        enabled: true,
    }
}

/// A pool whose oracle is the adapter (`with_adapter`) or the source itself.
fn world(with_adapter: bool, config: AssetConfig) -> World {
    let env = Env::default();
    // The pool's constructor requires the admin's auth below the root invocation.
    env.mock_all_auths_allowing_non_root_auth();
    env.ledger().set_timestamp(NOW);
    env.ledger().set_sequence_number(1_000);
    let admin = Address::generate(&env);
    let issuer = Address::generate(&env);
    let ustry = env
        .register_stellar_asset_contract_v2(issuer.clone())
        .address();
    let usdc = env
        .register_stellar_asset_contract_v2(issuer.clone())
        .address();

    let mock_id = register_mock(&env, &admin, DECIMALS);
    let mock = MockOracleClient::new(&env, &mock_id);
    let adapter = AegisAdapterClient::new(
        &env,
        &env.register(
            AegisAdapter,
            (
                admin.clone(),
                Address::generate(&env),
                mock_id.clone(),
                None::<Address>,
            ),
        ),
    );
    let (ustry_asset, usdc_asset) = (Asset::Stellar(ustry.clone()), Asset::Stellar(usdc.clone()));
    adapter.set_asset_config(&ustry_asset, &config);
    adapter.set_asset_config(&usdc_asset, &super::fixed_one());
    // The raw source needs a USDC price too: 1.0, fresh.
    mock.set_price(&to_mock(&usdc_asset), &ONE, &NOW);
    mock.set_price(&to_mock(&ustry_asset), &REF, &NOW);

    let oracle = if with_adapter {
        adapter.address.clone()
    } else {
        mock_id
    };
    let backstop = env.register(StubBackstop, ());
    let blnd = Address::generate(&env);
    let pool_id = env.register(
        pool::WASM,
        (
            admin.clone(),
            String::from_str(&env, "AegisFi test pool"),
            oracle,
            1_000_000u32,
            4u32,
            0i128,
            backstop,
            blnd,
        ),
    );
    let pool = PoolClient::new(&env, &pool_id);
    // USDC: the debt reserve (c_factor 0.95, l_factor 1.0). USTRY: collateral only (l_factor 0).
    let mut usdc_cfg = reserve(
        9_500_000,
        10_000_000,
        4_000_000,
        9_500_000,
        100_000_000 * SEVEN,
    );
    usdc_cfg.r_base = 5_000;
    usdc_cfg.r_one = 300_000;
    usdc_cfg.r_two = 1_000_000;
    usdc_cfg.r_three = 10_000_000;
    pool.queue_set_reserve(&usdc, &usdc_cfg);
    pool.set_reserve(&usdc);
    let mut ustry_cfg = reserve(C_FACTOR, 0, 500_000, 1_000_000, 68_000 * SEVEN);
    ustry_cfg.index = 1;
    pool.queue_set_reserve(&ustry, &ustry_cfg);
    pool.set_reserve(&ustry);
    pool.set_status(&0u32);

    // A lender and a borrower.
    let lender = Address::generate(&env);
    let borrower = Address::generate(&env);
    StellarAssetClient::new(&env, &usdc).mint(&lender, &POOL_USDC);
    StellarAssetClient::new(&env, &ustry).mint(&borrower, &SUPPLIED);
    let w = World {
        env: env.clone(),
        pool,
        mock,
        adapter: with_adapter.then_some(adapter),
        ustry,
        usdc,
        borrower: borrower.clone(),
    };
    w.pool.submit(
        &lender,
        &lender,
        &lender,
        &w.req(REQ_SUPPLY, &w.usdc, POOL_USDC),
    );
    w.pool.submit(
        &borrower,
        &borrower,
        &borrower,
        &w.req(REQ_SUPPLY_COLLATERAL, &w.ustry, SUPPLIED),
    );
    w
}

/// The adapter's bound for this position: supplied × cap price × c_factor, in USDC stroops.
fn bound() -> i128 {
    let cap_price = REF * (10_000 + guarded().cap_bps as i128) / 10_000;
    SUPPLIED * cap_price / ONE * C_FACTOR as i128 / SEVEN
}

/// The most an honest price lets the same position borrow.
fn honest_limit() -> i128 {
    SUPPLIED * REF / ONE * C_FACTOR as i128 / SEVEN
}

const TENTH_PCT: i128 = 1_000; // out of 1,000,000: 0.1 %

fn below(x: i128) -> i128 {
    x - x * TENTH_PCT / 1_000_000
}
fn above(x: i128) -> i128 {
    x + x * TENTH_PCT / 1_000_000
}

#[test]
fn the_real_pool_lends_the_honest_limit_and_not_more() {
    for with_adapter in [false, true] {
        let w = world(with_adapter, guarded());
        assert!(
            !w.borrow(above(honest_limit())),
            "adapter {with_adapter}: above the honest limit"
        );
        assert!(
            w.borrow(below(honest_limit())),
            "adapter {with_adapter}: just below the honest limit"
        );
    }
}

#[test]
fn without_the_adapter_a_pushed_source_makes_the_pool_lend_about_a_million() {
    let w = world(false, guarded());
    w.push(10_000); // x100
    let one_million = 1_000_000 * SEVEN;
    assert!(
        w.borrow(one_million),
        "the raw pool lends 1,000,000 USDC against 13,003 USTRY"
    );
    assert!(one_million > 80 * bound());
}

#[test]
fn with_the_adapter_the_pool_stops_at_the_bound_whatever_the_push() {
    for hundredths in [200i128, 1_000, 10_000, 100_000] {
        let w = world(true, guarded());
        w.push(hundredths);
        assert!(
            !w.borrow(1_000_000 * SEVEN),
            "x{} pushed: 1,000,000 USDC is refused",
            hundredths / 100
        );
        assert!(
            !w.borrow(above(bound())),
            "x{} pushed: just above the bound is refused",
            hundredths / 100
        );
        assert!(
            w.borrow(below(bound())),
            "x{} pushed: just below the bound is lent",
            hundredths / 100
        );
    }
}

#[test]
fn the_window_config_gives_the_same_bound() {
    let w = world(true, windowed());
    w.push(10_000);
    assert!(!w.borrow(above(bound())));
    assert!(w.borrow(below(bound())));
}

#[test]
fn a_silent_source_makes_the_real_pool_revert_the_borrow() {
    // D15: no config-free silence, but a source older than max_age is None; Blend then reverts (#1210), it does not lend.
    // Control: the same small borrow goes through while the source is fresh.
    assert!(world(true, guarded()).borrow(100 * SEVEN));
    let w = world(true, guarded());
    w.env.ledger().set_timestamp(NOW + 7_200);
    assert!(!w.borrow(100 * SEVEN));
    assert!(w
        .adapter
        .as_ref()
        .unwrap()
        .lastprice(&Asset::Stellar(w.ustry.clone()))
        .is_none());
}

/// The real pool lets its admin overwrite a pending admin proposal, including
/// with its own address. The pool guard relies on this to cancel a proposal
/// (`cancel_pool_admin_proposal`): Blend has no cancel call of its own.
#[test]
fn the_real_pool_lets_the_admin_overwrite_a_pending_proposal_with_itself() {
    let w = world(true, guarded());
    let admin = w.pool.get_admin();
    let attacker = Address::generate(&w.env);
    w.pool.propose_admin(&attacker);
    w.pool.propose_admin(&admin);
    // Whoever accepts now is the old admin: the pool's admin is unchanged.
    w.pool.accept_admin();
    assert_eq!(w.pool.get_admin(), admin);
}
