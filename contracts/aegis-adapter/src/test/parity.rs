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
        let price =
            if i.is_multiple_of(10) {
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

    // Downward ref moves against the source's recent window (D13): the cap
    // must cover every usable record. Zero and future records are ignored.
    let mut covers_records = Vec::new();
    let mut rnd = xorshift(0xD13_0C0E);
    let env = Env::default();
    for c in named_configs() {
        for _ in 0..30 {
            let new_ref = 1 + (c.ref_price * ((rnd() % 200) as i128)) / 100;
            let n = 1 + rnd() % 4;
            let mut records = soroban_sdk::Vec::<PriceData>::new(&env);
            let mut json = Vec::new();
            for _ in 0..n {
                let price = match rnd() % 8 {
                    0 => 0,
                    _ => 1 + (c.ref_price * ((rnd() % 200) as i128)) / 100,
                };
                let timestamp = if rnd().is_multiple_of(6) {
                    NOW + 1 + rnd() % 100
                } else {
                    NOW - rnd() % 3_600
                };
                records.push_back(pd(price, timestamp));
                json.push(format!(
                    "{{\"price\":\"{}\",\"timestamp\":\"{}\"}}",
                    price, timestamp
                ));
            }
            covers_records.push(format!(
                "{{\"config\":{},\"newRef\":\"{}\",\"records\":[{}],\"now\":\"{}\",\"allowed\":{}}}",
                cfg_json(&c),
                new_ref,
                json.join(","),
                NOW,
                crate::ref_covers_records(&c, new_ref, &records, NOW)
            ));
        }
    }

    // `within_step` (the ref updater's step rule) and `bound_price` (the clamp
    // applied to anything that gets stored or answered).
    let mut steps_json = Vec::new();
    let edges: [i128; 9] = [
        0,
        1,
        99,
        100,
        10_000,
        1_000_000_007,
        i128::MAX / 2,
        i128::MAX / 10_000,
        i128::MAX,
    ];
    for old in edges {
        for new in edges {
            for step in [0u32, 1, 100, 10_000, u32::MAX] {
                steps_json.push(format!(
                    "{{\"old\":\"{old}\",\"new\":\"{new}\",\"stepBps\":{step},\"allowed\":{}}}",
                    crate::within_step(old, new, step)
                ));
            }
        }
    }
    let mut bound_json = Vec::new();
    for c in named_configs() {
        for p in named_prices(&c) {
            bound_json.push(format!(
                "{{\"config\":{},\"price\":{},\"result\":{}}}",
                cfg_json(&c),
                pd_json(&Some(pd(p, NOW))),
                pd_json(&crate::bound_price(&c, pd(p, NOW)))
            ));
        }
    }

    // `set_ref_price` through the contract (D13, D14, D16): every outcome of the
    // ref updater's call, with no source, a fresh or stale latest price and a
    // window of records. A fresh asset each time, so the step interval (which the
    // TypeScript `refMove` leaves out on purpose) never applies.
    let mut ref_moves = Vec::new();
    let mut moves_cfgs = named_configs();
    moves_cfgs.push(fixed_one());
    for c in moves_cfgs {
        let r = c.ref_price;
        let new_refs: [i128; 11] = [
            0,
            -1,
            r / 2,
            r * 80 / 100,
            r * 95 / 100,
            r * 99 / 100,
            r,
            r * 101 / 100,
            r * 150 / 100,
            r * 1_000,
            i128::MAX / 2,
        ];
        // (records written oldest to newest as (percent of ref, seconds ago))
        let sources: [&[(i128, u64)]; 6] = [
            &[],
            &[(100, 10)],
            &[(40, 10)],
            &[(100, 100_000)],
            &[(300, 600), (95, 300), (96, 10)],
            &[(100, 900), (70, 500), (100, 10)],
        ];
        for recs in sources {
            // MAX_ASSETS bounds one adapter: a new one per source scenario.
            let s = setup();
            s.env.ledger().set_timestamp(NOW);
            for new_ref in new_refs {
                let asset = Asset::Stellar(Address::generate(&s.env));
                s.adapter.set_asset_config(&asset, &c);
                for (pct, ago) in recs {
                    s.source_price(&asset, r * pct / 100, NOW - ago);
                }
                let latest = s
                    .mock
                    .lastprice(&to_mock(&asset))
                    .map(|x| pd(x.price, x.timestamp));
                let history: Vec<PriceData> = s
                    .mock
                    .prices(&to_mock(&asset), &MAX_WINDOW_RECORDS)
                    .map(|rs| rs.iter().map(|x| pd(x.price, x.timestamp)).collect())
                    .unwrap_or_default();
                let outcome = match s.adapter.try_set_ref_price(&asset, &new_ref) {
                    Ok(Ok(())) => "ok",
                    Err(Ok(e)) => [
                        ("FixedRefLocked", AdapterError::FixedRefLocked),
                        ("RefBelowSource", AdapterError::RefBelowSource),
                        ("RefStepTooLarge", AdapterError::RefStepTooLarge),
                        ("InvalidConfig", AdapterError::InvalidConfig),
                    ]
                    .into_iter()
                    .find(|(_, code)| e == (*code).into())
                    .map(|(name, _)| name)
                    .unwrap_or_else(|| panic!("unexpected set_ref_price error {e:?}")),
                    other => panic!("unexpected set_ref_price outcome {other:?}"),
                };
                ref_moves.push(format!(
                    "{{\"config\":{},\"newRef\":\"{}\",\"latest\":{},\"history\":{},\"now\":\"{}\",\"result\":\"{}\"}}",
                    cfg_json(&c),
                    new_ref,
                    pd_json(&latest),
                    hist_json(&history),
                    NOW,
                    outcome
                ));
            }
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
        "{{\n\"generatedBy\":\"contracts/aegis-adapter/src/test.rs parity::adapter_vectors_match_the_fixture\",\n\"checkPrice\":[\n{}\n],\n\"lastprice\":[\n{}\n],\n\"window\":[\n{}\n],\n\"stored\":[\n{}\n],\n\"storable\":[\n{}\n],\n\"refCovers\":[\n{}\n],\n\"refCoversRecords\":[\n{}\n],\n\"withinStep\":[\n{}\n],\n\"boundPrice\":[\n{}\n],\n\"refMoves\":[\n{}\n],\n\"sequences\":[\n{}\n],\n\"nav\":[\n{}\n],\n\"standby\":[\n{}\n],\n\"validate\":[\n{}\n]\n}}\n",
        check_json.join(",\n"),
        last.join(",\n"),
        window.join(",\n"),
        stored.join(",\n"),
        storable_json.join(",\n"),
        covers.join(",\n"),
        covers_records.join(",\n"),
        steps_json.join(",\n"),
        bound_json.join(",\n"),
        ref_moves.join(",\n"),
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
