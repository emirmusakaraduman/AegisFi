#![no_std]
//! AegisFi pool guard (D15).
//!
//! The adapter has no pause: an oracle that returns `None` makes Blend revert
//! every transaction that prices the asset, liquidations included
//! (docs/INTERFACES.md §2). New borrowing is stopped with the Blend pool's own
//! status instead. Blend v2 blocks borrowing in every status above 1 and never
//! blocks filling a liquidation (`pool/src/pool/pool.rs:75-82`,
//! docs/INTERFACES.md §24).
//!
//! Only the pool admin can set the status, and the pool admin is a 2-of-3
//! multisig. This contract is the pool's admin so that one more key can act
//! fast: the adapter's guardian (read live from the adapter, so the guardian
//! is replaced only through the adapter's 7-day queue, D10) can put an active
//! pool on ice (status 2, "admin on-ice"). Nothing else.
//!
//! Everything else the pool admin can do goes through `admin_call`, signed by
//! this contract's admin (the multisig): reserve changes, `update_pool`,
//! setting the pool active again. The one exception is moving the pool admin
//! elsewhere (D16): that would take the guardian's pause right away at once,
//! so it goes through `queue_pool_admin` with the adapter's 7-day delay and
//! `admin_call` refuses `propose_admin`. The constructor checks that the
//! pool's oracle is the adapter whose guardian it trusts.
//!
//! Reserve limits (D18): for every reserve the guard keeps an upper limit on
//! `c_factor`, `l_factor` and `supply_cap`. `admin_call("queue_set_reserve")`
//! refuses a config above the asset's limit or for an asset without one, and
//! the constructor refuses a pool whose current reserves are not all within
//! their limits. So `B_max = supply_cap × p_cap × c_factor` holds for the
//! pool's own parameters too, not only for the adapter's price: the multisig
//! can raise a limit only through a 7-day queue the guardian can cancel, and
//! the guardian can cancel any reserve change queued on the pool. Blend's
//! `set_reserve` is permissionless, so a change queued on the pool is checked
//! when it is queued (through this contract) and not when it is applied.
//!
//! Precept (Templar's Blend v2 fork) needs an oracle with exactly 7
//! decimals. There the pool's oracle may be Templar's immutable
//! `sep40-rescale-adapter` in front of the AegisFi adapter: the constructor
//! accepts it only if its `config()` has `source` = the adapter and no
//! `aliases` (an alias could answer the RWA with another asset's price, such
//! as the fixed USDC) and its `decimals()` is 7 (docs/architecture/PRECEPT.md).
//!
//! Blend's permissionless `update_status` cannot undo status 2: from admin
//! on-ice it only moves on to frozen (5) when 75 % of the backstop is queued
//! for withdrawal (`pool/src/pool/status.rs:36-41`), which blocks supply but
//! not liquidations either.

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, Address, Env, Map, Symbol, TryFromVal, Val, Vec,
};

/// Blend v2 `PoolConfig` (pool/src/storage.rs:26). Same field names, so the
/// same XDR.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolConfig {
    pub oracle: Address,
    pub min_collateral: i128,
    pub bstop_rate: u32,
    pub status: u32,
    pub max_positions: u32,
}

/// Blend v2 `ReserveConfig` (pool/src/storage.rs:45-59). Same field names,
/// so the same XDR.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReserveConfig {
    pub index: u32,
    pub decimals: u32,
    pub c_factor: u32,
    pub l_factor: u32,
    pub util: u32,
    pub max_util: u32,
    pub r_base: u32,
    pub r_one: u32,
    pub r_two: u32,
    pub r_three: u32,
    pub reactivity: u32,
    pub supply_cap: i128,
    pub enabled: bool,
}

/// Upper limits on one reserve's parameters (D18). `c_factor` and
/// `l_factor` have 7 decimals (at most 1e7), `supply_cap` is in token units.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReserveLimit {
    pub max_c_factor: u32,
    pub max_l_factor: u32,
    pub max_supply_cap: i128,
}

/// A queued looser limit (D18).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QueuedLimit {
    pub limit: ReserveLimit,
    pub eta: u64,
}

/// The part of the Blend v2 pool this contract calls by name.
#[contractclient(name = "BlendPoolClient")]
pub trait BlendPool {
    fn get_config(env: Env) -> PoolConfig;
    fn set_status(env: Env, pool_status: u32);
    fn propose_admin(env: Env, new_admin: Address);
    fn accept_admin(env: Env);
    fn get_reserve_list(env: Env) -> Vec<Address>;
    fn cancel_set_reserve(env: Env, asset: Address);
}

/// The part of the AegisFi adapter this contract reads.
#[contractclient(name = "AdapterClient")]
pub trait Adapter {
    fn guardian(env: Env) -> Address;
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum GuardError {
    /// The caller is neither the admin nor the adapter's guardian.
    NotAuthorized = 1,
    /// `accept_admin` with no transfer proposed.
    NoPendingAdmin = 2,
    /// `admin_call("propose_admin", ..)`: the pool admin moves only through
    /// `queue_pool_admin` (D16).
    PoolAdminViaQueue = 3,
    /// `apply_pool_admin` or `cancel_pool_admin` with nothing queued.
    NothingQueued = 4,
    /// `apply_pool_admin` before the queued change's ETA.
    TimelockNotExpired = 5,
    /// `apply_pool_admin` or `accept_admin` after the grace period.
    QueuedChangeExpired = 6,
    /// The pool's oracle is not the adapter this guard reads its guardian from.
    WrongOracle = 7,
    /// A reserve without a limit (D18): `queue_set_reserve` for it, or a
    /// constructor whose pool lists it.
    NoReserveLimit = 8,
    /// A reserve config above its limit (D18).
    ReserveOverLimit = 9,
    /// `set_reserve_limit` would loosen a limit, or set the first one of a
    /// reserve the pool already lists: use `queue_reserve_limit` (D18).
    LimitLoosening = 10,
    /// A limit with `c_factor` or `l_factor` above 1e7 or a negative cap.
    InvalidLimit = 11,
    /// `admin_call("queue_set_reserve")` with arguments that are not
    /// `(Address, ReserveConfig)`.
    BadReserveArgs = 12,
    /// `accept_admin` by the adapter's guardian: the pausing key and the
    /// admin must stay two keys.
    SameAdminAndGuardian = 13,
}

/// Blend v2 status "admin on-ice": no borrowing, supply and liquidations go on.
pub const STATUS_ADMIN_ON_ICE: u32 = 2;
/// Delay of a pool admin move (D16), as the adapter's queue (D10).
pub const POOL_ADMIN_DELAY_SECS: u64 = 7 * 86_400;
/// How long a queued pool admin move or a proposed guard admin stays valid.
pub const GRACE_SECS: u64 = 7 * 86_400;
/// Delay of a looser reserve limit (D18), as the adapter's config queue.
pub const LIMIT_DELAY_SECS: u64 = 7 * 86_400;
/// 100 % in Blend's 7-decimal fixed point.
pub const SCALAR_7: u32 = 10_000_000;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 60 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    PendingAdmin,
    PendingAdminAt,
    QueuedPoolAdmin,
    Pool,
    Adapter,
    Limit(Address),
    QueuedLimit(Address),
    /// Every asset with a queued limit, listed or not yet listed by the pool
    /// (instance storage), so a change of admin can drop them all.
    QueuedAssets,
}

/// A queued pool admin move (D16).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QueuedPoolAdmin {
    pub address: Address,
    pub eta: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BorrowingPaused {
    pub by: Address,
    /// The pool status before the call. Above 1 nothing was changed.
    pub old_status: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminCall {
    #[topic]
    pub fn_name: Symbol,
    /// The call's arguments, so the monitor sees what was changed (D16).
    pub args: Vec<Val>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolAdminQueued {
    pub new_admin: Address,
    pub eta: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolAdminProposed {
    pub new_admin: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolAdminProposalCancelled {
    pub by: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolAdminCancelled {
    pub new_admin: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReserveLimitSet {
    #[topic]
    pub asset: Address,
    pub limit: ReserveLimit,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReserveLimitQueued {
    #[topic]
    pub asset: Address,
    pub limit: ReserveLimit,
    pub eta: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReserveLimitCancelled {
    #[topic]
    pub asset: Address,
    pub by: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QueuedReserveCancelled {
    #[topic]
    pub asset: Address,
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

#[contract]
pub struct PoolGuard;

#[contractimpl]
impl PoolGuard {
    /// `admin`: the multisig. `pool`: the Blend v2 pool this contract will be
    /// admin of (the pool's admin proposes it, then anyone calls
    /// `accept_pool_admin`). `adapter`: the AegisFi adapter whose guardian
    /// may pause borrowing. `limits` (D18): a limit for every reserve the
    /// pool lists, each reserve's current config within it (more assets may
    /// be given, for reserves still to be added).
    pub fn __constructor(
        env: Env,
        admin: Address,
        pool: Address,
        adapter: Address,
        limits: Map<Address, ReserveLimit>,
    ) {
        let client = BlendPoolClient::new(&env, &pool);
        let oracle = client.get_config().oracle;
        if oracle != adapter && !is_rescaler_of(&env, &oracle, &adapter) {
            panic_with_error!(&env, GuardError::WrongOracle);
        }
        for (asset, limit) in limits.iter() {
            check_limit(&env, &limit);
            env.storage()
                .persistent()
                .set(&DataKey::Limit(asset.clone()), &limit);
            extend_persistent(&env, &DataKey::Limit(asset));
        }
        for asset in client.get_reserve_list().iter() {
            let Some(limit) = limits.get(asset.clone()) else {
                panic_with_error!(&env, GuardError::NoReserveLimit);
            };
            if !within(&reserve_config(&env, &pool, &asset), &limit) {
                panic_with_error!(&env, GuardError::ReserveOverLimit);
            }
        }
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Pool, &pool);
        s.set(&DataKey::Adapter, &adapter);
        extend_instance(&env);
    }

    /// Stop new borrowing: an active pool (status 0 or 1) goes to admin
    /// on-ice (2). A pool already on ice or frozen is left as it is, so the
    /// guardian can never lift an admin freeze. The admin or the adapter's
    /// current guardian (`caller`) can. Liquidations keep running.
    pub fn pause_borrowing(env: Env, caller: Address) -> u32 {
        let admin = Self::admin(env.clone());
        if caller != admin && caller != Self::guardian(env.clone()) {
            panic_with_error!(&env, GuardError::NotAuthorized);
        }
        caller.require_auth();
        let pool = BlendPoolClient::new(&env, &Self::pool(env.clone()));
        let old_status = pool.get_config().status;
        if old_status < STATUS_ADMIN_ON_ICE {
            pool.set_status(&STATUS_ADMIN_ON_ICE);
        }
        extend_instance(&env);
        BorrowingPaused {
            by: caller,
            old_status,
        }
        .publish(&env);
        pool.get_config().status
    }

    /// Call a pool admin function as the pool admin: `set_status(0)` to
    /// lift a pause, `queue_set_reserve`, `set_reserve`, `update_pool`, …
    /// Admin (the multisig) only. `propose_admin` is refused: it goes through
    /// `queue_pool_admin` (D16). `queue_set_reserve` must stay within the
    /// asset's reserve limit (D18).
    pub fn admin_call(env: Env, fn_name: Symbol, args: Vec<Val>) -> Val {
        Self::admin(env.clone()).require_auth();
        if fn_name == Symbol::new(&env, "propose_admin") {
            panic_with_error!(&env, GuardError::PoolAdminViaQueue);
        }
        if fn_name == Symbol::new(&env, "queue_set_reserve") {
            check_queued_reserve(&env, &args);
        }
        extend_instance(&env);
        AdminCall {
            fn_name: fn_name.clone(),
            args: args.clone(),
        }
        .publish(&env);
        env.invoke_contract::<Val>(&Self::pool(env.clone()), &fn_name, args)
    }

    /// Queue moving the pool admin to `new_admin` (D16). After
    /// `POOL_ADMIN_DELAY_SECS` anyone can `apply_pool_admin`, which proposes
    /// it to the pool; `new_admin` then accepts on the pool. Admin only. The
    /// delay gives the guardian's pause right the same 7 days as a guardian
    /// change in the adapter.
    pub fn queue_pool_admin(env: Env, new_admin: Address) {
        Self::admin(env.clone()).require_auth();
        let eta = env.ledger().timestamp() + POOL_ADMIN_DELAY_SECS;
        env.storage().instance().set(
            &DataKey::QueuedPoolAdmin,
            &QueuedPoolAdmin {
                address: new_admin.clone(),
                eta,
            },
        );
        extend_instance(&env);
        PoolAdminQueued { new_admin, eta }.publish(&env);
    }

    /// Propose the queued pool admin to the pool once the delay has passed
    /// (within `GRACE_SECS`). Anyone can call it.
    pub fn apply_pool_admin(env: Env) {
        let s = env.storage().instance();
        let Some(q) = s.get::<_, QueuedPoolAdmin>(&DataKey::QueuedPoolAdmin) else {
            panic_with_error!(&env, GuardError::NothingQueued);
        };
        let now = env.ledger().timestamp();
        if now < q.eta {
            panic_with_error!(&env, GuardError::TimelockNotExpired);
        }
        if now > q.eta.saturating_add(GRACE_SECS) {
            panic_with_error!(&env, GuardError::QueuedChangeExpired);
        }
        s.remove(&DataKey::QueuedPoolAdmin);
        BlendPoolClient::new(&env, &Self::pool(env.clone())).propose_admin(&q.address);
        extend_instance(&env);
        PoolAdminProposed {
            new_admin: q.address,
        }
        .publish(&env);
    }

    /// Drop a queued pool admin move. The admin or the adapter's guardian
    /// (`caller`): the guardian's veto keeps the pool under the guard's
    /// limits and pause (D16, D18).
    pub fn cancel_pool_admin(env: Env, caller: Address) {
        require_admin_or_guardian(&env, &caller);
        let s = env.storage().instance();
        let Some(q) = s.get::<_, QueuedPoolAdmin>(&DataKey::QueuedPoolAdmin) else {
            panic_with_error!(&env, GuardError::NothingQueued);
        };
        s.remove(&DataKey::QueuedPoolAdmin);
        extend_instance(&env);
        PoolAdminCancelled {
            new_admin: q.address,
        }
        .publish(&env);
    }

    /// Withdraw a pool admin proposal that `apply_pool_admin` already made to
    /// the pool. Blend has no cancel call and its proposals never expire, so
    /// the guard proposes itself again, which replaces the pending address.
    /// The admin or the adapter's guardian: the veto of `cancel_pool_admin`
    /// must not end once the queue has run. Fails if the pool's admin is no
    /// longer this contract (the proposal was accepted).
    pub fn cancel_pool_admin_proposal(env: Env, caller: Address) {
        require_admin_or_guardian(&env, &caller);
        BlendPoolClient::new(&env, &Self::pool(env.clone()))
            .propose_admin(&env.current_contract_address());
        extend_instance(&env);
        PoolAdminProposalCancelled { by: caller }.publish(&env);
    }

    pub fn queued_pool_admin(env: Env) -> Option<QueuedPoolAdmin> {
        env.storage().instance().get(&DataKey::QueuedPoolAdmin)
    }

    /// Set a reserve's limit at once (D18). Admin only. Allowed only if it is
    /// no looser than the current limit in every field, or if the reserve has
    /// no limit and the pool does not list it yet. Anything else is
    /// `LimitLoosening`: use `queue_reserve_limit`. Drops a queued limit of
    /// the asset.
    pub fn set_reserve_limit(env: Env, asset: Address, limit: ReserveLimit) {
        Self::admin(env.clone()).require_auth();
        check_limit(&env, &limit);
        let key = DataKey::Limit(asset.clone());
        let allowed = match env.storage().persistent().get::<_, ReserveLimit>(&key) {
            Some(old) => no_looser(&limit, &old),
            None => !BlendPoolClient::new(&env, &Self::pool(env.clone()))
                .get_reserve_list()
                .contains(&asset),
        };
        if !allowed {
            panic_with_error!(&env, GuardError::LimitLoosening);
        }
        env.storage().persistent().set(&key, &limit);
        extend_persistent(&env, &key);
        env.storage()
            .persistent()
            .remove(&DataKey::QueuedLimit(asset.clone()));
        untrack_queued(&env, &asset);
        extend_instance(&env);
        ReserveLimitSet { asset, limit }.publish(&env);
    }

    /// Queue any reserve limit, looser ones included (D18). After
    /// `LIMIT_DELAY_SECS` anyone can `apply_reserve_limit`. Admin only.
    pub fn queue_reserve_limit(env: Env, asset: Address, limit: ReserveLimit) {
        Self::admin(env.clone()).require_auth();
        check_limit(&env, &limit);
        let eta = env.ledger().timestamp() + LIMIT_DELAY_SECS;
        let key = DataKey::QueuedLimit(asset.clone());
        env.storage().persistent().set(
            &key,
            &QueuedLimit {
                limit: limit.clone(),
                eta,
            },
        );
        extend_persistent(&env, &key);
        track_queued(&env, &asset);
        extend_instance(&env);
        ReserveLimitQueued { asset, limit, eta }.publish(&env);
    }

    /// Apply a queued reserve limit once its delay has passed (within
    /// `GRACE_SECS`). Anyone can call it.
    pub fn apply_reserve_limit(env: Env, asset: Address) {
        let qkey = DataKey::QueuedLimit(asset.clone());
        let Some(q) = env.storage().persistent().get::<_, QueuedLimit>(&qkey) else {
            panic_with_error!(&env, GuardError::NothingQueued);
        };
        let now = env.ledger().timestamp();
        if now < q.eta {
            panic_with_error!(&env, GuardError::TimelockNotExpired);
        }
        if now > q.eta.saturating_add(GRACE_SECS) {
            panic_with_error!(&env, GuardError::QueuedChangeExpired);
        }
        env.storage().persistent().remove(&qkey);
        untrack_queued(&env, &asset);
        let key = DataKey::Limit(asset.clone());
        env.storage().persistent().set(&key, &q.limit);
        extend_persistent(&env, &key);
        extend_instance(&env);
        ReserveLimitSet {
            asset,
            limit: q.limit,
        }
        .publish(&env);
    }

    /// Drop a queued reserve limit. The admin or the adapter's guardian.
    pub fn cancel_reserve_limit(env: Env, caller: Address, asset: Address) {
        require_admin_or_guardian(&env, &caller);
        let qkey = DataKey::QueuedLimit(asset.clone());
        if !env.storage().persistent().has(&qkey) {
            panic_with_error!(&env, GuardError::NothingQueued);
        }
        env.storage().persistent().remove(&qkey);
        untrack_queued(&env, &asset);
        extend_instance(&env);
        ReserveLimitCancelled { asset, by: caller }.publish(&env);
    }

    /// Cancel a reserve change queued on the pool (`cancel_set_reserve`).
    /// The admin or the adapter's guardian: a veto on every reserve change
    /// during Blend's own 7-day delay, including one queued before a limit
    /// was tightened (D18).
    pub fn cancel_queued_reserve(env: Env, caller: Address, asset: Address) {
        require_admin_or_guardian(&env, &caller);
        BlendPoolClient::new(&env, &Self::pool(env.clone())).cancel_set_reserve(&asset);
        extend_instance(&env);
        QueuedReserveCancelled { asset, by: caller }.publish(&env);
    }

    pub fn reserve_limit(env: Env, asset: Address) -> Option<ReserveLimit> {
        env.storage().persistent().get(&DataKey::Limit(asset))
    }

    pub fn queued_reserve_limit(env: Env, asset: Address) -> Option<QueuedLimit> {
        env.storage().persistent().get(&DataKey::QueuedLimit(asset))
    }

    /// Complete the pool's admin transfer to this contract after the pool's
    /// admin called `propose_admin(<this contract>)`. Anyone can call it.
    pub fn accept_pool_admin(env: Env) {
        BlendPoolClient::new(&env, &Self::pool(env.clone())).accept_admin();
        extend_instance(&env);
    }

    /// Step 1 of this contract's admin transfer (as the adapter's, D6). The
    /// proposal expires after `GRACE_SECS` (D16). There is no delay and no
    /// guardian veto, on purpose and like the adapter's: a guardian that could
    /// cancel an admin handover could lock the admin out (D16). What the admin
    /// queued is dropped on accept instead (see `accept_admin`).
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

    /// Step 2: the proposed admin accepts. Whatever the old admin queued (a
    /// pool admin move, reserve limits) is dropped: a taken-over admin key must
    /// not leave a change that anyone can apply 7 days later. The new admin
    /// queues again what it wants.
    pub fn accept_admin(env: Env) {
        let s = env.storage().instance();
        let Some(new_admin) = s.get::<_, Address>(&DataKey::PendingAdmin) else {
            panic_with_error!(&env, GuardError::NoPendingAdmin);
        };
        new_admin.require_auth();
        if new_admin == Self::guardian(env.clone()) {
            panic_with_error!(&env, GuardError::SameAdminAndGuardian);
        }
        // A missing timestamp counts as expired (fail closed).
        let at: u64 = s.get(&DataKey::PendingAdminAt).unwrap_or(0);
        if env.ledger().timestamp() > at.saturating_add(GRACE_SECS) {
            panic_with_error!(&env, GuardError::QueuedChangeExpired);
        }
        let old_admin = Self::admin(env.clone());
        s.set(&DataKey::Admin, &new_admin);
        s.remove(&DataKey::PendingAdmin);
        s.remove(&DataKey::PendingAdminAt);
        s.remove(&DataKey::QueuedPoolAdmin);
        // Every queued limit, also of an asset the pool does not list yet.
        let tracked: Vec<Address> = s.get(&DataKey::QueuedAssets).unwrap_or(Vec::new(&env));
        for asset in tracked.iter() {
            env.storage()
                .persistent()
                .remove(&DataKey::QueuedLimit(asset));
        }
        s.remove(&DataKey::QueuedAssets);
        extend_instance(&env);
        AdminSet {
            old_admin,
            new_admin,
        }
        .publish(&env);
    }

    /// Extend the instance TTL and the TTL of every listed reserve's limit.
    /// Anyone can call it.
    pub fn extend_ttl(env: Env) {
        extend_instance(&env);
        for asset in BlendPoolClient::new(&env, &Self::pool(env.clone()))
            .get_reserve_list()
            .iter()
        {
            let key = DataKey::Limit(asset);
            if env.storage().persistent().has(&key) {
                extend_persistent(&env, &key);
            }
        }
    }

    pub fn admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }

    pub fn pending_admin(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::PendingAdmin)
    }

    pub fn pool(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Pool).unwrap()
    }

    pub fn adapter(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Adapter).unwrap()
    }

    /// The adapter's current guardian: the only key besides the admin that
    /// can pause borrowing.
    pub fn guardian(env: Env) -> Address {
        AdapterClient::new(&env, &Self::adapter(env.clone())).guardian()
    }
}

/// True if `oracle` is a Precept `sep40-rescale-adapter` (immutable, no
/// admin) that forwards every read, unaliased, to `adapter` at 7 decimals.
/// Its `config()` is read as a map so only the two fields used must match.
fn is_rescaler_of(env: &Env, oracle: &Address, adapter: &Address) -> bool {
    let Ok(Ok(config)) = env.try_invoke_contract::<Map<Symbol, Val>, soroban_sdk::Error>(
        oracle,
        &Symbol::new(env, "config"),
        Vec::new(env),
    ) else {
        return false;
    };
    let source = config
        .get(Symbol::new(env, "source"))
        .and_then(|v| Address::try_from_val(env, &v).ok());
    let aliases = config
        .get(Symbol::new(env, "aliases"))
        .and_then(|v| Map::<Val, Val>::try_from_val(env, &v).ok());
    let decimals = env.try_invoke_contract::<u32, soroban_sdk::Error>(
        oracle,
        &Symbol::new(env, "decimals"),
        Vec::new(env),
    );
    source.as_ref() == Some(adapter)
        && aliases.is_some_and(|a| a.is_empty())
        && matches!(decimals, Ok(Ok(7)))
}

fn require_admin_or_guardian(env: &Env, caller: &Address) {
    if *caller != PoolGuard::admin(env.clone()) && *caller != PoolGuard::guardian(env.clone()) {
        panic_with_error!(env, GuardError::NotAuthorized);
    }
    caller.require_auth();
}

fn track_queued(env: &Env, asset: &Address) {
    let s = env.storage().instance();
    let mut list: Vec<Address> = s.get(&DataKey::QueuedAssets).unwrap_or(Vec::new(env));
    if !list.contains(asset) {
        list.push_back(asset.clone());
        s.set(&DataKey::QueuedAssets, &list);
    }
}

fn untrack_queued(env: &Env, asset: &Address) {
    let s = env.storage().instance();
    let mut list: Vec<Address> = s.get(&DataKey::QueuedAssets).unwrap_or(Vec::new(env));
    if let Some(i) = list.first_index_of(asset) {
        list.remove(i);
        s.set(&DataKey::QueuedAssets, &list);
    }
}

fn check_limit(env: &Env, limit: &ReserveLimit) {
    if limit.max_c_factor > SCALAR_7 || limit.max_l_factor > SCALAR_7 || limit.max_supply_cap < 0 {
        panic_with_error!(env, GuardError::InvalidLimit);
    }
}

/// True if `config` is within `limit` (D18).
pub fn within(config: &ReserveConfig, limit: &ReserveLimit) -> bool {
    config.c_factor <= limit.max_c_factor
        && config.l_factor <= limit.max_l_factor
        && config.supply_cap <= limit.max_supply_cap
}

/// True if `new` is no looser than `old` in every field.
pub fn no_looser(new: &ReserveLimit, old: &ReserveLimit) -> bool {
    new.max_c_factor <= old.max_c_factor
        && new.max_l_factor <= old.max_l_factor
        && new.max_supply_cap <= old.max_supply_cap
}

/// `admin_call("queue_set_reserve", [asset, config])`: the asset needs a
/// limit and the config must be within it.
fn check_queued_reserve(env: &Env, args: &Vec<Val>) {
    let (Some(a), Some(c)) = (args.get(0), args.get(1)) else {
        panic_with_error!(env, GuardError::BadReserveArgs);
    };
    if args.len() != 2 {
        panic_with_error!(env, GuardError::BadReserveArgs);
    }
    let (Ok(asset), Ok(config)) = (
        Address::try_from_val(env, &a),
        ReserveConfig::try_from_val(env, &c),
    ) else {
        panic_with_error!(env, GuardError::BadReserveArgs);
    };
    let Some(limit) = env
        .storage()
        .persistent()
        .get::<_, ReserveLimit>(&DataKey::Limit(asset))
    else {
        panic_with_error!(env, GuardError::NoReserveLimit);
    };
    if !within(&config, &limit) {
        panic_with_error!(env, GuardError::ReserveOverLimit);
    }
}

/// The pool's current config of `asset`: `get_reserve(asset).config`. Read
/// as a map so that only `ReserveConfig` has to match Blend's layout.
fn reserve_config(env: &Env, pool: &Address, asset: &Address) -> ReserveConfig {
    let reserve: Map<Symbol, Val> = env.invoke_contract(
        pool,
        &Symbol::new(env, "get_reserve"),
        Vec::from_array(env, [asset.to_val()]),
    );
    let Some(raw) = reserve.get(Symbol::new(env, "config")) else {
        panic_with_error!(env, GuardError::BadReserveArgs);
    };
    let Ok(config) = ReserveConfig::try_from_val(env, &raw) else {
        panic_with_error!(env, GuardError::BadReserveArgs);
    };
    config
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
