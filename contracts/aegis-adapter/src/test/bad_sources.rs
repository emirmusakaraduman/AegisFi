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
    pub fn prices(_e: Env, _asset: Asset, _records: u32) -> Option<soroban_sdk::Vec<PriceData>> {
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
