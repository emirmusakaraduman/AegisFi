extern crate std;

use crate::{
    AdminCall, GuardError, PoolConfig, PoolGuard, PoolGuardClient, ReserveConfig, ReserveLimit,
    GRACE_SECS, LIMIT_DELAY_SECS, POOL_ADMIN_DELAY_SECS, STATUS_ADMIN_ON_ICE,
};
use soroban_sdk::{
    contract, contractimpl, contracttype, map, symbol_short,
    testutils::{Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke},
    vec, Address, Env, Event, IntoVal, Map, Symbol, Val, Vec,
};

mod mock_oracle {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/mock_oracle.wasm");
}
mod adapter {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/aegis_adapter.wasm");
}

const NOW: u64 = 1_800_000_000;
const WEEK: u64 = 7 * 86_400;

/// A stand-in for the Blend v2 pool with the same admin and status rules
/// (blend-contracts-v2 0bf9b74): `set_status` and `propose_admin` need the
/// admin, `accept_admin` the proposed admin; `require_action_allowed`
/// (pool/src/pool/pool.rs:75-82) blocks borrowing above status 1 and supply
/// above status 3, and never blocks filling a liquidation.
#[contract]
pub struct MockPool;

#[contracttype]
enum PoolKey {
    Admin,
    Proposed,
    Config,
    List,
    Reserve(Address),
    Queued(Address),
}

/// Blend v2 `Reserve` (pool/src/pool/reserve.rs): the guard reads only
/// `config`; `data` and `scalar` stand in for the rest.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reserve {
    pub asset: Address,
    pub config: ReserveConfig,
    pub data: u32,
    pub scalar: i128,
}

#[contractimpl]
impl MockPool {
    pub fn __constructor(env: Env, admin: Address, oracle: Address) {
        env.storage().instance().set(&PoolKey::Admin, &admin);
        env.storage().instance().set(
            &PoolKey::Config,
            &PoolConfig {
                oracle,
                min_collateral: 0,
                bstop_rate: 1_000_000,
                status: 0,
                max_positions: 4,
            },
        );
    }
    pub fn get_config(env: Env) -> PoolConfig {
        env.storage().instance().get(&PoolKey::Config).unwrap()
    }
    pub fn get_admin(env: Env) -> Address {
        env.storage().instance().get(&PoolKey::Admin).unwrap()
    }
    pub fn set_status(env: Env, pool_status: u32) {
        Self::get_admin(env.clone()).require_auth();
        assert!(matches!(pool_status, 0 | 2 | 3 | 4), "BadRequest");
        let mut c = Self::get_config(env.clone());
        c.status = pool_status;
        env.storage().instance().set(&PoolKey::Config, &c);
    }
    pub fn update_pool(
        env: Env,
        backstop_take_rate: u32,
        max_positions: u32,
        min_collateral: i128,
    ) {
        Self::get_admin(env.clone()).require_auth();
        let mut c = Self::get_config(env.clone());
        c.bstop_rate = backstop_take_rate;
        c.max_positions = max_positions;
        c.min_collateral = min_collateral;
        env.storage().instance().set(&PoolKey::Config, &c);
    }
    pub fn propose_admin(env: Env, new_admin: Address) {
        Self::get_admin(env.clone()).require_auth();
        env.storage().instance().set(&PoolKey::Proposed, &new_admin);
    }
    pub fn accept_admin(env: Env) {
        let p: Address = env.storage().instance().get(&PoolKey::Proposed).unwrap();
        p.require_auth();
        env.storage().instance().set(&PoolKey::Admin, &p);
        env.storage().instance().remove(&PoolKey::Proposed);
    }
    pub fn get_reserve_list(env: Env) -> Vec<Address> {
        env.storage()
            .instance()
            .get(&PoolKey::List)
            .unwrap_or(Vec::new(&env))
    }
    pub fn get_reserve(env: Env, asset: Address) -> Reserve {
        env.storage()
            .instance()
            .get(&PoolKey::Reserve(asset))
            .unwrap()
    }
    /// Blend: admin; applied by `set_reserve` (anyone) after the delay
    /// (none here, as in status 6).
    pub fn queue_set_reserve(env: Env, asset: Address, metadata: ReserveConfig) {
        Self::get_admin(env.clone()).require_auth();
        env.storage()
            .instance()
            .set(&PoolKey::Queued(asset), &metadata);
    }
    pub fn cancel_set_reserve(env: Env, asset: Address) {
        Self::get_admin(env.clone()).require_auth();
        env.storage().instance().remove(&PoolKey::Queued(asset));
    }
    pub fn set_reserve(env: Env, asset: Address) -> u32 {
        let config: ReserveConfig = env
            .storage()
            .instance()
            .get(&PoolKey::Queued(asset.clone()))
            .unwrap();
        env.storage()
            .instance()
            .remove(&PoolKey::Queued(asset.clone()));
        let mut list = Self::get_reserve_list(env.clone());
        if !list.contains(&asset) {
            list.push_back(asset.clone());
            env.storage().instance().set(&PoolKey::List, &list);
        }
        env.storage().instance().set(
            &PoolKey::Reserve(asset.clone()),
            &Reserve {
                asset,
                config,
                data: 0,
                scalar: 10_000_000,
            },
        );
        list.len() - 1
    }
    pub fn has_queued(env: Env, asset: Address) -> bool {
        env.storage().instance().has(&PoolKey::Queued(asset))
    }
    /// Request types 4 (borrow), 0 (supply), 6 (fill a user liquidation).
    pub fn action_allowed(env: Env, request_type: u32) -> bool {
        let status = Self::get_config(env).status;
        !((status > 1 && (request_type == 4 || request_type == 9))
            || (status > 3 && (request_type == 2 || request_type == 0)))
    }
}

/// Templar's `sep40-rescale-adapter` (precept `6da63a5`), the parts the guard
/// reads: `config() -> { source, aliases }` and `decimals() -> 7`.
#[contract]
pub struct MockRescaler;

#[contracttype]
#[derive(Clone)]
pub struct RescalerConfig {
    pub source: Address,
    pub aliases: Map<Address, Address>,
}

#[contractimpl]
impl MockRescaler {
    pub fn __constructor(env: Env, source: Address, aliases: Map<Address, Address>, decimals: u32) {
        env.storage()
            .instance()
            .set(&symbol_short!("cfg"), &RescalerConfig { source, aliases });
        env.storage()
            .instance()
            .set(&symbol_short!("dec"), &decimals);
    }
    pub fn config(env: Env) -> RescalerConfig {
        env.storage().instance().get(&symbol_short!("cfg")).unwrap()
    }
    pub fn decimals(env: Env) -> u32 {
        env.storage().instance().get(&symbol_short!("dec")).unwrap()
    }
}

struct Setup<'a> {
    env: Env,
    multisig: Address,
    guardian: Address,
    rwa: Address,
    adapter: adapter::Client<'a>,
    pool: MockPoolClient<'a>,
    guard: PoolGuardClient<'a>,
}

fn setup() -> Setup<'static> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let multisig = Address::generate(&env);
    let guardian = Address::generate(&env);
    let source = env.register(
        mock_oracle::WASM,
        (
            multisig.clone(),
            mock_oracle::Asset::Other(symbol_short!("USD")),
            14u32,
            300u32,
        ),
    );
    let adapter_id = env.register(
        adapter::WASM,
        (multisig.clone(), guardian.clone(), source, None::<Address>),
    );
    let pool_id = env.register(MockPool, (multisig.clone(), adapter_id.clone()));
    let pool = MockPoolClient::new(&env, &pool_id);
    // The RWA reserve is set up before the guard takes over (status 6).
    let rwa = Address::generate(&env);
    pool.queue_set_reserve(&rwa, &rwa_reserve(8_000_000, 100_000));
    pool.set_reserve(&rwa);
    let guard_id = env.register(
        PoolGuard,
        (
            multisig.clone(),
            pool_id.clone(),
            adapter_id.clone(),
            map![&env, (rwa.clone(), rwa_limit())],
        ),
    );
    let guard = PoolGuardClient::new(&env, &guard_id);
    // The pool's admin (the multisig) hands the pool to the guard.
    pool.propose_admin(&guard_id);
    guard.accept_pool_admin();
    assert_eq!(pool.get_admin(), guard_id);
    Setup {
        adapter: adapter::Client::new(&env, &adapter_id),
        env,
        multisig,
        guardian,
        rwa,
        pool,
        guard,
    }
}

/// An RWA reserve as the risk engine sets it: never lent (`l_factor` 0).
fn rwa_reserve(c_factor: u32, supply_cap: i128) -> ReserveConfig {
    ReserveConfig {
        index: 0,
        decimals: 7,
        c_factor,
        l_factor: 0,
        util: 1_000_000,
        max_util: 1_000_000 + 1,
        r_base: 1_000,
        r_one: 0,
        r_two: 0,
        r_three: 0,
        reactivity: 0,
        supply_cap,
        enabled: true,
    }
}

fn rwa_limit() -> ReserveLimit {
    ReserveLimit {
        max_c_factor: 8_000_000,
        max_l_factor: 0,
        max_supply_cap: 100_000,
    }
}

fn queue_reserve_args(env: &Env, asset: &Address, config: ReserveConfig) -> Vec<Val> {
    vec![env, asset.into_val(env), config.into_val(env)]
}

const BORROW: u32 = 4;
const SUPPLY: u32 = 0;
const FILL_LIQUIDATION: u32 = 6;

#[test]
fn the_guardian_stops_new_borrowing_and_liquidations_keep_running() {
    let s = setup();
    assert!(s.pool.action_allowed(&BORROW));
    assert_eq!(s.guard.pause_borrowing(&s.guardian), STATUS_ADMIN_ON_ICE);
    assert_eq!(s.env.auths()[0].0, s.guardian);
    assert_eq!(s.pool.get_config().status, STATUS_ADMIN_ON_ICE);
    assert!(!s.pool.action_allowed(&BORROW), "borrowing stopped");
    assert!(
        s.pool.action_allowed(&FILL_LIQUIDATION),
        "liquidations go on"
    );
    assert!(s.pool.action_allowed(&SUPPLY), "supply (and repay) go on");
    // The adapter keeps pricing: nothing was paused there.
    assert_eq!(s.guard.guardian(), s.adapter.guardian());
}

#[test]
fn a_stranger_cannot_pause_and_the_guardian_cannot_unpause() {
    let s = setup();
    let stranger = Address::generate(&s.env);
    assert_eq!(
        s.guard.try_pause_borrowing(&stranger),
        Err(Ok(GuardError::NotAuthorized.into()))
    );
    s.guard.pause_borrowing(&s.guardian);
    // Lifting the pause is a pool admin call: the multisig only.
    let id = s.guard.address.clone();
    let args: Vec<Val> = vec![&s.env, 0u32.into_val(&s.env)];
    s.env.mock_auths(&[MockAuth {
        address: &s.guardian,
        invoke: &MockAuthInvoke {
            contract: &id,
            fn_name: "admin_call",
            args: (Symbol::new(&s.env, "set_status"), args.clone()).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    assert!(s
        .guard
        .try_admin_call(&Symbol::new(&s.env, "set_status"), &args)
        .is_err());
    assert_eq!(s.pool.get_config().status, STATUS_ADMIN_ON_ICE);
    s.env.mock_all_auths();
    s.guard
        .admin_call(&Symbol::new(&s.env, "set_status"), &args);
    assert_eq!(s.env.auths()[0].0, s.multisig);
    assert_eq!(s.pool.get_config().status, 0);
}

#[test]
fn the_guardian_never_lifts_an_admin_freeze() {
    let s = setup();
    let freeze: Vec<Val> = vec![&s.env, 4u32.into_val(&s.env)];
    s.guard
        .admin_call(&Symbol::new(&s.env, "set_status"), &freeze);
    assert_eq!(s.guard.pause_borrowing(&s.guardian), 4);
    assert_eq!(s.pool.get_config().status, 4);
}

#[test]
fn the_admin_runs_every_other_pool_admin_function() {
    let s = setup();
    let args: Vec<Val> = vec![
        &s.env,
        2_000_000u32.into_val(&s.env),
        6u32.into_val(&s.env),
        5i128.into_val(&s.env),
    ];
    s.guard
        .admin_call(&Symbol::new(&s.env, "update_pool"), &args);
    // Every call is published with its arguments (D16).
    assert_eq!(
        s.env.events().all(),
        [AdminCall {
            fn_name: Symbol::new(&s.env, "update_pool"),
            args: args.clone(),
        }
        .to_xdr(&s.env, &s.guard.address)]
    );
    let c = s.pool.get_config();
    assert_eq!(
        (c.bstop_rate, c.max_positions, c.min_collateral),
        (2_000_000, 6, 5)
    );
}

#[test]
fn the_pool_admin_moves_only_through_the_seven_day_queue() {
    // D16: an instant `propose_admin` would take the guardian's pause away
    // without the delay that protects a guardian change in the adapter.
    let s = setup();
    let next = Address::generate(&s.env);
    assert_eq!(
        s.guard
            .try_admin_call(
                &Symbol::new(&s.env, "propose_admin"),
                &vec![&s.env, next.into_val(&s.env)],
            )
            .err(),
        Some(Ok(GuardError::PoolAdminViaQueue.into()))
    );
    s.guard.queue_pool_admin(&next);
    assert_eq!(
        s.guard.try_apply_pool_admin(),
        Err(Ok(GuardError::TimelockNotExpired.into()))
    );
    // The guardian can still pause during the delay.
    s.guard.pause_borrowing(&s.guardian);
    s.env.ledger().set_timestamp(NOW + POOL_ADMIN_DELAY_SECS);
    s.guard.apply_pool_admin();
    s.pool.accept_admin();
    assert_eq!(s.pool.get_admin(), next);
    assert_eq!(
        s.guard.try_apply_pool_admin(),
        Err(Ok(GuardError::NothingQueued.into()))
    );
}

#[test]
fn a_queued_pool_admin_move_can_be_cancelled_and_expires() {
    let s = setup();
    let next = Address::generate(&s.env);
    s.guard.queue_pool_admin(&next);
    // The guardian can cancel it too (D16, D18): its veto keeps the pool
    // under the guard's pause and limits.
    s.guard.cancel_pool_admin(&s.guardian);
    assert_eq!(s.env.auths()[0].0, s.guardian);
    assert_eq!(s.guard.queued_pool_admin(), None);
    s.guard.queue_pool_admin(&next);
    let stranger = Address::generate(&s.env);
    assert_eq!(
        s.guard.try_cancel_pool_admin(&stranger),
        Err(Ok(GuardError::NotAuthorized.into()))
    );
    s.guard.cancel_pool_admin(&s.multisig);
    s.guard.queue_pool_admin(&next);
    s.env
        .ledger()
        .set_timestamp(NOW + POOL_ADMIN_DELAY_SECS + GRACE_SECS + 1);
    assert_eq!(
        s.guard.try_apply_pool_admin(),
        Err(Ok(GuardError::QueuedChangeExpired.into()))
    );
}

#[test]
fn the_guard_refuses_a_pool_priced_by_another_oracle() {
    let s = setup();
    let other = Address::generate(&s.env);
    let pool_id = s
        .env
        .register(MockPool, (s.multisig.clone(), other.clone()));
    let adapter_id = s.adapter.address.clone();
    let multisig = s.multisig.clone();
    let none: Map<Address, ReserveLimit> = Map::new(&s.env);
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        s.env
            .register(PoolGuard, (multisig, pool_id, adapter_id, none));
    }));
    assert!(r.is_err(), "WrongOracle");
}

#[test]
fn the_pausing_key_follows_the_adapters_guardian_queue() {
    let s = setup();
    let next = Address::generate(&s.env);
    s.adapter.queue_guardian(&next);
    s.env.ledger().set_timestamp(NOW + WEEK);
    s.adapter.apply_guardian();
    assert_eq!(s.guard.guardian(), next);
    assert_eq!(
        s.guard.try_pause_borrowing(&s.guardian),
        Err(Ok(GuardError::NotAuthorized.into())),
        "the old guardian has no rights left"
    );
    s.guard.pause_borrowing(&next);
    assert_eq!(s.pool.get_config().status, STATUS_ADMIN_ON_ICE);
}

#[test]
fn the_guard_admin_moves_in_two_steps_and_not_by_the_guardian() {
    let s = setup();
    let id = s.guard.address.clone();
    s.env.mock_auths(&[MockAuth {
        address: &s.guardian,
        invoke: &MockAuthInvoke {
            contract: &id,
            fn_name: "set_admin",
            args: (s.guardian.clone(),).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    assert!(s.guard.try_set_admin(&s.guardian).is_err());
    s.env.mock_all_auths();
    assert_eq!(
        s.guard.try_accept_admin(),
        Err(Ok(GuardError::NoPendingAdmin.into()))
    );
    let next = Address::generate(&s.env);
    s.guard.set_admin(&next);
    assert_eq!(s.guard.admin(), s.multisig);
    s.guard.accept_admin();
    assert_eq!(s.guard.admin(), next);
    assert_eq!(s.guard.pending_admin(), None);
}

// ---------------------------------------------------------------------------
// D18: reserve limits
// ---------------------------------------------------------------------------

#[test]
fn d18_a_reserve_change_above_its_limit_is_refused() {
    let s = setup();
    let qsr = Symbol::new(&s.env, "queue_set_reserve");
    // c_factor above the limit.
    assert_eq!(
        s.guard
            .try_admin_call(
                &qsr,
                &queue_reserve_args(&s.env, &s.rwa, rwa_reserve(8_500_000, 100_000))
            )
            .err(),
        Some(Ok(GuardError::ReserveOverLimit.into()))
    );
    // supply_cap above the limit.
    assert_eq!(
        s.guard
            .try_admin_call(
                &qsr,
                &queue_reserve_args(&s.env, &s.rwa, rwa_reserve(8_000_000, 100_001))
            )
            .err(),
        Some(Ok(GuardError::ReserveOverLimit.into()))
    );
    // Lending the RWA (l_factor > 0) is above the limit too.
    let mut lent = rwa_reserve(8_000_000, 100_000);
    lent.l_factor = 1;
    assert_eq!(
        s.guard
            .try_admin_call(&qsr, &queue_reserve_args(&s.env, &s.rwa, lent))
            .err(),
        Some(Ok(GuardError::ReserveOverLimit.into()))
    );
    assert!(!s.pool.has_queued(&s.rwa));
    // Within the limit (here: lower) it goes through.
    s.guard.admin_call(
        &qsr,
        &queue_reserve_args(&s.env, &s.rwa, rwa_reserve(7_000_000, 50_000)),
    );
    s.pool.set_reserve(&s.rwa);
    let c = s.pool.get_reserve(&s.rwa).config;
    assert_eq!((c.c_factor, c.supply_cap), (7_000_000, 50_000));
}

#[test]
fn d18_a_reserve_without_a_limit_cannot_be_added_or_changed() {
    let s = setup();
    let other = Address::generate(&s.env);
    assert_eq!(
        s.guard
            .try_admin_call(
                &Symbol::new(&s.env, "queue_set_reserve"),
                &queue_reserve_args(&s.env, &other, rwa_reserve(1, 1))
            )
            .err(),
        Some(Ok(GuardError::NoReserveLimit.into()))
    );
    // Malformed arguments are refused, not passed through.
    assert_eq!(
        s.guard
            .try_admin_call(
                &Symbol::new(&s.env, "queue_set_reserve"),
                &vec![&s.env, other.into_val(&s.env)]
            )
            .err(),
        Some(Ok(GuardError::BadReserveArgs.into()))
    );
    // A new asset the pool does not list yet gets its first limit at once.
    s.guard.set_reserve_limit(&other, &rwa_limit());
    s.guard.admin_call(
        &Symbol::new(&s.env, "queue_set_reserve"),
        &queue_reserve_args(&s.env, &other, rwa_reserve(5_000_000, 10)),
    );
    assert!(s.pool.has_queued(&other));
}

#[test]
fn d18_the_constructor_refuses_reserves_without_a_limit_or_above_it() {
    let s = setup();
    let adapter_id = s.adapter.address.clone();
    let multisig = s.multisig.clone();
    let pool_id = s.pool.address.clone();
    let rwa = s.rwa.clone();
    let env = s.env.clone();
    let deploy = |limits: Map<Address, ReserveLimit>| {
        let (e, m, p, a) = (
            env.clone(),
            multisig.clone(),
            pool_id.clone(),
            adapter_id.clone(),
        );
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            e.register(PoolGuard, (m, p, a, limits));
        }))
        .is_err()
    };
    assert!(deploy(Map::new(&env)), "NoReserveLimit");
    let mut tight = rwa_limit();
    tight.max_c_factor = 7_999_999;
    assert!(deploy(map![&env, (rwa.clone(), tight)]), "ReserveOverLimit");
    let mut bad = rwa_limit();
    bad.max_c_factor = 10_000_001;
    assert!(deploy(map![&env, (rwa.clone(), bad)]), "InvalidLimit");
    assert!(!deploy(map![&env, (rwa, rwa_limit())]));
}

#[test]
fn d18_a_limit_tightens_at_once_and_loosens_only_through_the_queue() {
    let s = setup();
    let mut tighter = rwa_limit();
    tighter.max_supply_cap = 90_000;
    s.guard.set_reserve_limit(&s.rwa, &tighter);
    assert_eq!(s.guard.reserve_limit(&s.rwa), Some(tighter.clone()));
    let mut looser = rwa_limit();
    looser.max_c_factor = 9_000_000;
    assert_eq!(
        s.guard.try_set_reserve_limit(&s.rwa, &looser),
        Err(Ok(GuardError::LimitLoosening.into()))
    );
    s.guard.queue_reserve_limit(&s.rwa, &looser);
    assert_eq!(
        s.guard.try_apply_reserve_limit(&s.rwa),
        Err(Ok(GuardError::TimelockNotExpired.into()))
    );
    s.env.ledger().set_timestamp(NOW + LIMIT_DELAY_SECS);
    s.guard.apply_reserve_limit(&s.rwa);
    assert_eq!(s.guard.reserve_limit(&s.rwa), Some(looser));
    assert_eq!(
        s.guard.try_apply_reserve_limit(&s.rwa),
        Err(Ok(GuardError::NothingQueued.into()))
    );
}

#[test]
fn d18_a_reserve_queued_before_the_guard_cannot_get_a_limit_at_once() {
    // Blend's `set_reserve` is permissionless: a change the old pool admin
    // queued before handing the pool to the guard can still be applied by
    // anyone. Such a reserve gets listed without a limit; its first limit
    // then needs the 7-day queue, which the guardian can cancel.
    let s = setup();
    let late = Address::generate(&s.env);
    // (mock_all_auths stands in for the old admin's signature)
    s.pool
        .queue_set_reserve(&late, &rwa_reserve(9_000_000, 1_000_000));
    s.pool.set_reserve(&late);
    assert_eq!(
        s.guard.try_set_reserve_limit(&late, &rwa_limit()),
        Err(Ok(GuardError::LimitLoosening.into()))
    );
    // And no further change to it passes the guard without a limit.
    assert_eq!(
        s.guard
            .try_admin_call(
                &Symbol::new(&s.env, "queue_set_reserve"),
                &queue_reserve_args(&s.env, &late, rwa_reserve(9_500_000, 1_000_000))
            )
            .err(),
        Some(Ok(GuardError::NoReserveLimit.into()))
    );
}

#[test]
fn d18_the_guardian_vetoes_a_looser_limit_and_a_queued_reserve_change() {
    let s = setup();
    let mut looser = rwa_limit();
    looser.max_c_factor = 9_500_000;
    s.guard.queue_reserve_limit(&s.rwa, &looser);
    s.guard.cancel_reserve_limit(&s.guardian, &s.rwa);
    assert_eq!(s.env.auths()[0].0, s.guardian);
    assert_eq!(s.guard.queued_reserve_limit(&s.rwa), None);
    s.env.ledger().set_timestamp(NOW + LIMIT_DELAY_SECS);
    assert_eq!(
        s.guard.try_apply_reserve_limit(&s.rwa),
        Err(Ok(GuardError::NothingQueued.into()))
    );
    // A reserve change queued on the pool can be cancelled by the guardian.
    s.guard.admin_call(
        &Symbol::new(&s.env, "queue_set_reserve"),
        &queue_reserve_args(&s.env, &s.rwa, rwa_reserve(8_000_000, 100_000)),
    );
    assert!(s.pool.has_queued(&s.rwa));
    s.guard.cancel_queued_reserve(&s.guardian, &s.rwa);
    assert!(!s.pool.has_queued(&s.rwa));
    let stranger = Address::generate(&s.env);
    assert_eq!(
        s.guard.try_cancel_queued_reserve(&stranger, &s.rwa),
        Err(Ok(GuardError::NotAuthorized.into()))
    );
    assert_eq!(
        s.guard.try_cancel_reserve_limit(&stranger, &s.rwa),
        Err(Ok(GuardError::NotAuthorized.into()))
    );
}

#[test]
fn d18_the_guardian_cannot_set_limits() {
    let s = setup();
    let id = s.guard.address.clone();
    let mut looser = rwa_limit();
    looser.max_c_factor = 9_000_000;
    s.env.mock_auths(&[MockAuth {
        address: &s.guardian,
        invoke: &MockAuthInvoke {
            contract: &id,
            fn_name: "queue_reserve_limit",
            args: (s.rwa.clone(), looser.clone()).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    assert!(s.guard.try_queue_reserve_limit(&s.rwa, &looser).is_err());
}

#[test]
fn precept_a_pool_behind_an_unaliased_7_decimal_rescaler_of_the_adapter_is_accepted() {
    // Precept needs 7 decimals; Templar's immutable rescale adapter in front
    // of the AegisFi adapter is accepted, anything that could re-route or
    // re-scale prices is not.
    let s = setup();
    let adapter_id = s.adapter.address.clone();
    let deploy = |aliased: bool, decimals: u32, source: Address| {
        let mut aliases: Map<Address, Address> = Map::new(&s.env);
        if aliased {
            aliases.set(Address::generate(&s.env), Address::generate(&s.env));
        }
        let rescaler = s.env.register(MockRescaler, (source, aliases, decimals));
        let pool_id = s.env.register(MockPool, (s.multisig.clone(), rescaler));
        let (e, m, a) = (s.env.clone(), s.multisig.clone(), adapter_id.clone());
        let none: Map<Address, ReserveLimit> = Map::new(&e);
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            e.register(PoolGuard, (m, pool_id, a, none));
        }))
        .is_ok()
    };
    assert!(deploy(false, 7, adapter_id.clone()));
    assert!(
        !deploy(true, 7, adapter_id.clone()),
        "aliases re-route assets"
    );
    assert!(!deploy(false, 14, adapter_id.clone()), "not 7 decimals");
    assert!(
        !deploy(false, 7, Address::generate(&s.env)),
        "another source"
    );
}

mod edges;

#[test]
fn anyone_can_extend_the_ttl_of_the_guard_and_its_limits() {
    use soroban_sdk::testutils::storage::{Instance as _, Persistent as _};
    let s = setup();
    let id = s.guard.address.clone();
    // Let the entries age, then extend with nobody's signature.
    let seq = s.env.ledger().sequence();
    s.env.ledger().set_sequence_number(seq + 40 * 17_280);
    s.env.set_auths(&[]);
    s.guard.extend_ttl();
    s.env.as_contract(&id, || {
        let full = 90 * 17_280;
        assert_eq!(s.env.storage().instance().get_ttl(), full);
        assert_eq!(
            s.env
                .storage()
                .persistent()
                .get_ttl(&crate::DataKey::Limit(s.rwa.clone())),
            full
        );
    });
}
