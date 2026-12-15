#![no_std]
//! Testnet-only SEP-40 oracle whose admin writes prices.
//!
//! Plays the AegisFi adapter's source oracle on testnet (Phase 4) and in tests,
//! where it stands in for Reflector Pulse: fresh, stale, missing or manipulated
//! prices are all one `set_price` call away. Never use it for real value.
//!
//! Differences from Script3's `mock-sep-40` (the mock Blend's own tests use):
//! prices are written per asset with an explicit timestamp, and timestamps are
//! stored as given, not rounded to `resolution`, so tests can control a
//! price's age to the second.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    Env, Symbol, Vec,
};

/// SEP-40 asset. Same name and shape as the SEP-40 spec, so its XDR equals
/// the `Asset` of Blend, Reflector and the AegisFi adapter.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// SEP-40 price record. `price` is scaled by `10^decimals()`; `timestamp` is
/// in seconds.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum MockOracleError {
    /// `set_price` with a timestamp older than the asset's latest record.
    TimestampNotIncreasing = 1,
    /// More than 18 decimals (Blend reserves allow at most 18).
    InvalidDecimals = 2,
    /// Resolution of 0 seconds.
    InvalidResolution = 3,
    /// `accept_admin` with no transfer proposed.
    NoPendingAdmin = 4,
}

/// Records kept per asset; older ones are dropped.
pub const MAX_HISTORY: u32 = 64;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 29 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    /// Proposed by `set_admin`, becomes admin on `accept_admin`.
    PendingAdmin,
    Base,
    Decimals,
    Resolution,
    Assets,
    /// Price records of one asset, oldest first.
    History(Asset),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceSet {
    #[topic]
    pub asset: Asset,
    pub price: i128,
    pub timestamp: u64,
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
pub struct MockOracle;

#[contractimpl]
impl MockOracle {
    pub fn __constructor(env: Env, admin: Address, base: Asset, decimals: u32, resolution: u32) {
        if decimals > 18 {
            panic_with_error!(&env, MockOracleError::InvalidDecimals);
        }
        if resolution == 0 {
            panic_with_error!(&env, MockOracleError::InvalidResolution);
        }
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Base, &base);
        s.set(&DataKey::Decimals, &decimals);
        s.set(&DataKey::Resolution, &resolution);
        s.set(&DataKey::Assets, &Vec::<Asset>::new(&env));
        extend_instance(&env);
    }

    // ---------------------------------------------------------------------
    // SEP-40
    // ---------------------------------------------------------------------

    pub fn base(env: Env) -> Asset {
        env.storage().instance().get(&DataKey::Base).unwrap()
    }

    /// Assets that have at least one price.
    pub fn assets(env: Env) -> Vec<Asset> {
        env.storage().instance().get(&DataKey::Assets).unwrap()
    }

    pub fn decimals(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Decimals).unwrap()
    }

    /// Resolution in seconds (informational; timestamps are not rounded to it).
    pub fn resolution(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Resolution).unwrap()
    }

    /// The record with exactly this timestamp, if any.
    pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        history(&env, &asset)
            .iter()
            .find(|p| p.timestamp == timestamp)
    }

    /// Up to `records` most recent records, newest first (like Reflector).
    pub fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>> {
        let h = history(&env, &asset);
        let mut out = Vec::new(&env);
        let mut i = h.len();
        while i > 0 && out.len() < records {
            i -= 1;
            out.push_back(h.get_unchecked(i));
        }
        if out.is_empty() {
            None
        } else {
            Some(out)
        }
    }

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        history(&env, &asset).last()
    }

    // ---------------------------------------------------------------------
    // Admin
    // ---------------------------------------------------------------------

    /// Write a price. Any `price` is accepted, including 0 and negative values,
    /// so tests can feed bad data to the adapter. A timestamp equal to the
    /// latest record replaces it; an older one is rejected.
    pub fn set_price(env: Env, asset: Asset, price: i128, timestamp: u64) {
        Self::admin(env.clone()).require_auth();

        let key = DataKey::History(asset.clone());
        let mut h = history(&env, &asset);
        match h.last() {
            Some(last) if timestamp < last.timestamp => {
                panic_with_error!(&env, MockOracleError::TimestampNotIncreasing)
            }
            Some(last) if timestamp == last.timestamp => {
                h.set(h.len() - 1, PriceData { price, timestamp });
            }
            _ => {
                h.push_back(PriceData { price, timestamp });
                if h.len() > MAX_HISTORY {
                    h.pop_front();
                }
            }
        }
        env.storage().persistent().set(&key, &h);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);

        let mut assets = Self::assets(env.clone());
        if !assets.contains(&asset) {
            assets.push_back(asset.clone());
            env.storage().instance().set(&DataKey::Assets, &assets);
        }
        extend_instance(&env);

        PriceSet {
            asset,
            price,
            timestamp,
        }
        .publish(&env);
    }

    /// Step 1 of a two-step transfer (as the adapter's): a mistyped address
    /// can no longer lock the oracle.
    pub fn set_admin(env: Env, new_admin: Address) {
        let admin = Self::admin(env.clone());
        admin.require_auth();
        env.storage()
            .instance()
            .set(&DataKey::PendingAdmin, &new_admin);
        extend_instance(&env);
        AdminProposed {
            admin,
            pending_admin: new_admin,
        }
        .publish(&env);
    }

    /// Step 2: the proposed admin accepts.
    pub fn accept_admin(env: Env) {
        let s = env.storage().instance();
        let Some(new_admin) = s.get::<_, Address>(&DataKey::PendingAdmin) else {
            panic_with_error!(&env, MockOracleError::NoPendingAdmin);
        };
        new_admin.require_auth();
        let old_admin = Self::admin(env.clone());
        s.set(&DataKey::Admin, &new_admin);
        s.remove(&DataKey::PendingAdmin);
        extend_instance(&env);
        AdminSet {
            old_admin,
            new_admin,
        }
        .publish(&env);
    }

    pub fn pending_admin(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::PendingAdmin)
    }

    pub fn admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }
}

fn history(env: &Env, asset: &Asset) -> Vec<PriceData> {
    env.storage()
        .persistent()
        .get(&DataKey::History(asset.clone()))
        .unwrap_or_else(|| Vec::new(env))
}

fn extend_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[cfg(test)]
mod test;
