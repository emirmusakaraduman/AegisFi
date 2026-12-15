extern crate std;

use crate::{
    AdminProposed, AdminSet, Asset, MockOracle, MockOracleClient, MockOracleError, PriceData,
    PriceSet, MAX_HISTORY,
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
fn set_admin_is_two_steps_and_only_the_proposed_address_accepts() {
    let s = setup();
    let new_admin = Address::generate(&s.env);
    assert_eq!(
        s.oracle.try_accept_admin(),
        Err(Ok(MockOracleError::NoPendingAdmin.into()))
    );
    s.oracle.set_admin(&new_admin);
    assert_eq!(
        s.env.events().all(),
        [AdminProposed {
            admin: s.admin.clone(),
            pending_admin: new_admin.clone()
        }
        .to_xdr(&s.env, &s.oracle.address)]
    );
    // Proposed, not moved: a mistyped address cannot lock the oracle.
    assert_eq!(s.oracle.admin(), s.admin);
    assert_eq!(s.oracle.pending_admin(), Some(new_admin.clone()));
    s.oracle.accept_admin();
    assert_eq!(s.env.auths()[0].0, new_admin);
    assert_eq!(
        s.env.events().all(),
        [AdminSet {
            old_admin: s.admin.clone(),
            new_admin: new_admin.clone()
        }
        .to_xdr(&s.env, &s.oracle.address)]
    );
    assert_eq!(s.oracle.admin(), new_admin);
    assert_eq!(s.oracle.pending_admin(), None);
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

#[test]
fn history_matches_a_reference_model_over_random_writes() {
    // Model: a Vec of records, oldest first, same-timestamp replaces the last,
    // older timestamps are rejected, at most MAX_HISTORY kept.
    let mut x: u64 = 0x0AC1E;
    let mut next = move || {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        x
    };
    let s = setup();
    let other = Asset::Stellar(Address::generate(&s.env));
    let mut model: std::vec::Vec<PriceData> = std::vec::Vec::new();
    let mut ts = 1_000u64;
    for _ in 0..300 {
        match next() % 4 {
            0 => {} // same timestamp: replaces
            1 => {
                // An older one is refused and changes nothing.
                if let Some(last) = model.last() {
                    let older = last.timestamp - 1 - next() % last.timestamp.min(500);
                    assert_eq!(
                        s.oracle.try_set_price(&s.rwa, &1, &older),
                        Err(Ok(MockOracleError::TimestampNotIncreasing.into()))
                    );
                }
                continue;
            }
            _ => ts += 1 + next() % 600,
        }
        let price = (next() % 2_000_000) as i128 - 1_000_000;
        s.oracle.set_price(&s.rwa, &price, &ts);
        // A second asset must not disturb the first one's history.
        s.oracle.set_price(&other, &7, &ts);
        match model.last() {
            Some(l) if l.timestamp == ts => *model.last_mut().unwrap() = pd(price, ts),
            _ => {
                model.push(pd(price, ts));
                if model.len() > MAX_HISTORY as usize {
                    model.remove(0);
                }
            }
        }
        assert_eq!(s.oracle.lastprice(&s.rwa), model.last().cloned());
        let n = (next() % 80) as u32;
        let got = s.oracle.prices(&s.rwa, &n);
        let want: std::vec::Vec<PriceData> = model.iter().rev().take(n as usize).cloned().collect();
        match got {
            None => assert!(want.is_empty()),
            Some(got) => assert_eq!(got.iter().collect::<std::vec::Vec<_>>(), want),
        }
        // `price(ts)` finds exactly the retained records.
        let probe = model[(next() % model.len() as u64) as usize].clone();
        assert_eq!(s.oracle.price(&s.rwa, &probe.timestamp), Some(probe));
    }
    assert_eq!(s.oracle.assets().len(), 2, "each asset listed once");
}
