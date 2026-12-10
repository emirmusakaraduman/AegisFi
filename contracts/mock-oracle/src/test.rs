extern crate std;

use crate::{
    AdminSet, Asset, MockOracle, MockOracleClient, MockOracleError, PriceData, PriceSet,
    MAX_HISTORY,
};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Events as _},
    vec, Address, Env, Event, FromVal, IntoVal, Symbol, Val, Vec as SorobanVec,
};

struct Setup<'a> {
    env: Env,
    admin: Address,
    oracle: MockOracleClient<'a>,
    rwa: Asset,
}

fn setup() -> Setup<'static> {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let base = Asset::Other(symbol_short!("USD"));
    let id = env.register(MockOracle, (admin.clone(), base, 14u32, 300u32));
    let oracle = MockOracleClient::new(&env, &id);
    let rwa = Asset::Stellar(Address::generate(&env));
    Setup {
        env,
        admin,
        oracle,
        rwa,
    }
}

fn pd(price: i128, timestamp: u64) -> PriceData {
    PriceData { price, timestamp }
}

#[test]
fn constructor_stores_config() {
    let s = setup();
    assert_eq!(s.oracle.base(), Asset::Other(symbol_short!("USD")));
    assert_eq!(s.oracle.decimals(), 14);
    assert_eq!(s.oracle.resolution(), 300);
    assert_eq!(s.oracle.admin(), s.admin);
    assert_eq!(s.oracle.assets(), vec![&s.env]);
}

#[test]
#[should_panic(expected = "Error(Contract, #2)")] // MockOracleError::InvalidDecimals
fn constructor_rejects_more_than_18_decimals() {
    let env = Env::default();
    env.register(
        MockOracle,
        (
            Address::generate(&env),
            Asset::Other(symbol_short!("USD")),
            19u32,
            300u32,
        ),
    );
}

#[test]
fn unknown_asset_has_no_price() {
    let s = setup();
    assert_eq!(s.oracle.lastprice(&s.rwa), None);
    assert_eq!(s.oracle.price(&s.rwa, &100), None);
    assert_eq!(s.oracle.prices(&s.rwa, &5), None);
}

#[test]
fn set_price_then_read_it_back() {
    let s = setup();
    s.oracle.set_price(&s.rwa, &105_000_000_000_000, &1_000);
    assert_eq!(
        s.oracle.lastprice(&s.rwa),
        Some(pd(105_000_000_000_000, 1_000))
    );
    assert_eq!(
        s.oracle.price(&s.rwa, &1_000),
        Some(pd(105_000_000_000_000, 1_000))
    );
    assert_eq!(s.oracle.price(&s.rwa, &999), None);
    assert_eq!(s.oracle.assets(), vec![&s.env, s.rwa.clone()]);
}

#[test]
fn set_price_requires_admin_and_emits_an_event() {
    let s = setup();
    s.oracle.set_price(&s.rwa, &7, &10);
    assert_eq!(
        s.env.auths()[0].0,
        s.admin,
        "set_price must be authorized by the admin"
    );
    assert_eq!(
        s.env.events().all(),
        [PriceSet {
            asset: s.rwa.clone(),
            price: 7,
            timestamp: 10
        }
        .to_xdr(&s.env, &s.oracle.address)]
    );
}

#[test]
fn set_price_without_auth_fails() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let id = env.register(
        MockOracle,
        (admin, Asset::Other(symbol_short!("USD")), 14u32, 300u32),
    );
    let oracle = MockOracleClient::new(&env, &id);
    assert!(oracle
        .try_set_price(&Asset::Other(symbol_short!("X")), &1, &1)
        .is_err());
}

#[test]
fn prices_are_newest_first_and_limited() {
    let s = setup();
    for (i, t) in [100u64, 200, 300].iter().enumerate() {
        s.oracle.set_price(&s.rwa, &(i as i128 + 1), t);
    }
    assert_eq!(
        s.oracle.prices(&s.rwa, &2),
        Some(vec![&s.env, pd(3, 300), pd(2, 200)])
    );
    assert_eq!(
        s.oracle.prices(&s.rwa, &10),
        Some(vec![&s.env, pd(3, 300), pd(2, 200), pd(1, 100)])
    );
    assert_eq!(s.oracle.prices(&s.rwa, &0), None);
}

#[test]
fn same_timestamp_replaces_older_timestamp_is_rejected() {
    let s = setup();
    s.oracle.set_price(&s.rwa, &1, &100);
    s.oracle.set_price(&s.rwa, &2, &100);
    assert_eq!(s.oracle.prices(&s.rwa, &10), Some(vec![&s.env, pd(2, 100)]));
    assert_eq!(
        s.oracle.try_set_price(&s.rwa, &3, &99),
        Err(Ok(MockOracleError::TimestampNotIncreasing.into()))
    );
}

#[test]
fn accepts_zero_and_negative_prices_for_adapter_tests() {
    let s = setup();
    s.oracle.set_price(&s.rwa, &0, &1);
    assert_eq!(s.oracle.lastprice(&s.rwa), Some(pd(0, 1)));
    s.oracle.set_price(&s.rwa, &-5, &2);
    assert_eq!(s.oracle.lastprice(&s.rwa), Some(pd(-5, 2)));
}

#[test]
fn history_is_capped() {
    let s = setup();
    for t in 1..=(MAX_HISTORY as u64 + 5) {
        s.oracle.set_price(&s.rwa, &(t as i128), &t);
    }
    let all = s.oracle.prices(&s.rwa, &1_000).unwrap();
    assert_eq!(all.len(), MAX_HISTORY);
    assert_eq!(all.last().unwrap(), pd(6, 6));
    assert_eq!(s.oracle.price(&s.rwa, &5), None);
}

#[test]
fn set_admin_moves_admin_rights() {
    let s = setup();
    let new_admin = Address::generate(&s.env);
    s.oracle.set_admin(&new_admin);
    assert_eq!(
        s.env.events().all(),
        [AdminSet {
            old_admin: s.admin.clone(),
            new_admin: new_admin.clone()
        }
        .to_xdr(&s.env, &s.oracle.address)]
    );
    assert_eq!(s.oracle.admin(), new_admin);
    s.oracle.set_price(&s.rwa, &1, &1);
    assert_eq!(s.env.auths()[0].0, new_admin);
}

#[test]
fn asset_xdr_matches_sep40() {
    // SEP-40 `Asset::Other(Symbol)` is `Vec[Symbol("Other"), Symbol(..)]`.
    let s = setup();
    let val: Val = Asset::Other(symbol_short!("USD")).into_val(&s.env);
    let parts = SorobanVec::<Val>::from_val(&s.env, &val);
    assert_eq!(parts.len(), 2);
    assert_eq!(
        Symbol::from_val(&s.env, &parts.get_unchecked(0)),
        symbol_short!("Other")
    );
    assert_eq!(
        Symbol::from_val(&s.env, &parts.get_unchecked(1)),
        symbol_short!("USD")
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #3)")] // MockOracleError::InvalidResolution
fn constructor_rejects_zero_resolution() {
    let env = Env::default();
    env.register(
        MockOracle,
        (
            Address::generate(&env),
            Asset::Other(symbol_short!("USD")),
            14u32,
            0u32,
        ),
    );
}

#[test]
fn set_admin_without_auth_fails() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let id = env.register(
        MockOracle,
        (
            admin.clone(),
            Asset::Other(symbol_short!("USD")),
            14u32,
            300u32,
        ),
    );
    let oracle = MockOracleClient::new(&env, &id);
    assert!(oracle.try_set_admin(&Address::generate(&env)).is_err());
    assert_eq!(oracle.admin(), admin);
}

#[test]
fn prices_with_zero_records_is_none() {
    let s = setup();
    s.oracle.set_price(&s.rwa, &1, &1);
    assert_eq!(s.oracle.prices(&s.rwa, &0), None);
    assert_eq!(
        s.oracle.prices(&s.rwa, &u32::MAX),
        Some(vec![&s.env, pd(1, 1)])
    );
}
