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
