//! Property and edge-case tests: pseudo-random inputs (a fixed-seed xorshift,
//! so a failure reproduces) against the pure checks and the deployed contract.
//! They assert the invariants the design rests on, not exact answers:
//! every answer is at most the cap, positive, never older than Blend's 24 h
//! limit, and a fresh positive source price is never answered with `None`.

use super::*;
use crate::{
    fall_confirmed, floor_price, last_good, ref_covers_source, storable, usable_stored, validate,
    within_step,
};
use core::cell::Cell;

struct Rng(u64);

impl Rng {
    /// A fixed stream per test, or, when `AEGIS_PROP_SEED` is set (CI sets a
    /// random one and prints it), the same stream mixed with that seed, so
    /// every run explores new inputs and a failure reproduces from the seed.
    fn seeded(base: u64) -> Rng {
        let extra = std::env::var("AEGIS_PROP_SEED")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(0);
        if extra != 0 {
            std::eprintln!("AEGIS_PROP_SEED={extra} base={base:#x}");
        }
        // xorshift needs a non-zero state.
        Rng((base ^ extra.wrapping_mul(0x9E37_79B9_7F4A_7C15)).max(1))
    }
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    /// Uniform-ish in `0..n` (`n > 0`).
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

/// A random valid guarded config (no NAV check) with `window_secs` possibly on.
fn random_guarded(r: &mut Rng) -> AssetConfig {
    let cap_bps = r.below(2_000) as u32;
    let config = AssetConfig {
        mode: PriceMode::Guarded,
        ref_price: r.below(1_000_000_000_000_000) as i128 + 1,
        cap_bps,
        hard_band_bps: cap_bps + r.below(20_000) as u32,
        low_band_bps: r.below(10_001) as u32,
        window_secs: if r.below(3) == 0 { 0 } else { r.below(7_200) },
        max_age_secs: r.below(3_000) + 1,
        max_ref_step_bps: 0,
        min_ref_interval_secs: REF_INTERVAL,
        nav_asset: NavAsset::Off,
        disagree_bps: 0,
        confirm_secs: 0,
        nav_max_age_secs: 0,
        fallback_secs: 0,
    };
    assert!(validate(&config));
    config
}

fn random_price(r: &mut Rng, reference: i128) -> i128 {
    match r.below(10) {
        0 => 0,
        1 => -(r.below(1_000_000) as i128),
        2 => i128::MAX - r.below(10) as i128,
        3 => i128::MIN + r.below(10) as i128,
        4 => reference.saturating_mul(r.below(1_000) as i128 + 1),
        _ => reference.saturating_mul(r.below(30_000) as i128) / 10_000,
    }
}

#[test]
fn windowed_check_price_invariants_hold_for_random_history_and_stored_prices() {
    let env = Env::default();
    let mut r = Rng::seeded(0xA11C_E5ED);
    let (mut above, mut from_window, mut from_store, mut at_cap_only) = (0u32, 0u32, 0u32, 0u32);
    for _ in 0..20_000u32 {
        let config = random_guarded(&mut r);
        let cap = cap_price(&config).unwrap();
        let floor = floor_price(&config).unwrap();
        let price = random_price(&mut r, config.ref_price);
        let ts = NOW - r.below(2 * config.max_age_secs + 1);
        let data = pd(price, ts);
        let fresh = NOW - ts <= config.max_age_secs;

        // A history of up to MAX_WINDOW_RECORDS records, some stale, some future.
        let mut history = soroban_sdk::Vec::new(&env);
        for _ in 0..r.below(MAX_WINDOW_RECORDS as u64 + 1) {
            let t = if r.below(15) == 0 {
                NOW + 1 + r.below(100)
            } else {
                NOW - r.below(10_000)
            };
            history.push_back(pd(random_price(&mut r, config.ref_price), t));
        }
        let stored = match r.below(3) {
            0 => None,
            _ => Some(pd(
                random_price(&mut r, config.ref_price),
                NOW - r.below(2 * BLEND_MAX_PRICE_AGE_SECS),
            )),
        };

        let history_calls = Cell::new(0u32);
        let stored_calls = Cell::new(0u32);
        let out = check_price(
            &config,
            data.clone(),
            NOW,
            || {
                history_calls.set(history_calls.get() + 1);
                Some(history.clone())
            },
            || {
                stored_calls.set(stored_calls.get() + 1);
                stored.clone()
            },
        );

        let band = band_of(&config, price);
        // D15: None only for a stale or non-positive latest price.
        assert_eq!(out.is_some(), fresh && price > 0, "{config:?} {data:?}");
        let Some(out) = out else {
            assert_eq!(history_calls.get() + stored_calls.get(), 0);
            continue;
        };
        assert!(
            out.price > 0 && out.price <= cap,
            "{config:?} {data:?} {out:?}"
        );
        assert!(out.timestamp <= NOW, "no future timestamp");
        assert!(
            NOW - out.timestamp <= BLEND_MAX_PRICE_AGE_SECS,
            "Blend's 24 h check must accept it: {out:?}"
        );
        match band {
            Some(Band::Inside) => {
                assert_eq!(out, pd(price.min(cap), ts));
                assert_eq!(history_calls.get() + stored_calls.get(), 0, "lazy reads");
            }
            Some(Band::Below) => {
                assert_eq!(out, data, "a drop passes unchanged (D14)");
                assert_eq!(history_calls.get() + stored_calls.get(), 0, "lazy reads");
            }
            Some(Band::Above) => {
                above += 1;
                assert!(history_calls.get() <= 1, "history read at most once");
                assert!(stored_calls.get() <= 1, "stored read at most once");
                if config.window_secs == 0 {
                    assert_eq!(history_calls.get(), 0, "window off never reads history");
                }
                // A fallback below the lower band stands in only for the window (D16).
                if out.price < floor {
                    assert!(NOW - out.timestamp <= config.window_secs, "{out:?}");
                }
                let w = if config.window_secs == 0 {
                    None
                } else {
                    last_good(&config, &history, NOW)
                };
                let st = usable_stored(&config, stored.clone(), NOW);
                match (&w, &st) {
                    (None, None) => {
                        at_cap_only += 1;
                        assert_eq!(out, pd(cap, ts), "no fallback: the cap (D15)");
                    }
                    (Some(_), _) => from_window += 1,
                    (None, Some(_)) => from_store += 1,
                }
                // The answer is never newer than the newest usable fallback.
                if let (Some(w), Some(st)) = (&w, &st) {
                    assert!(out.timestamp == w.timestamp.max(st.timestamp));
                }
            }
            None => unreachable!("a fresh positive price on a validated config has a band"),
        }
    }
    assert!(
        above > 1_000 && from_window > 100 && from_store > 100 && at_cap_only > 100,
        "{above} above, {from_window} window, {from_store} stored, {at_cap_only} cap only"
    );
}

#[test]
fn the_nav_check_only_raises_an_answer_and_stays_below_ref_less_disagree() {
    let env = Env::default();
    let asset = Asset::Other(symbol_short!("X"));
    let mut r = Rng::seeded(0xD17_0001);
    let (mut held, mut kept) = (0u32, 0u32);
    for _ in 0..20_000u32 {
        let mut config = random_guarded(&mut r);
        config.nav_asset = NavAsset::Feed(asset.clone());
        config.disagree_bps = 1 + r.below(9_998) as u32;
        config.confirm_secs = 1 + r.below(3_300);
        config.nav_max_age_secs = 1 + r.below(86_000);
        config.window_secs = r.below(3_600);
        let cap = cap_price(&config).unwrap();
        let price = random_price(&mut r, config.ref_price);
        let data = pd(price, NOW - r.below(config.max_age_secs + 1));
        let mut history = soroban_sdk::Vec::new(&env);
        let n = r.below(MAX_WINDOW_RECORDS as u64 + 1);
        for i in 0..n {
            let p = if r.below(2) == 0 {
                config.ref_price
            } else {
                random_price(&mut r, config.ref_price)
            };
            history.push_back(pd(p, NOW - i * 300 - r.below(300)));
        }
        let nav = pd(
            random_price(&mut r, config.ref_price),
            NOW - r.below(2 * config.nav_max_age_secs + 1),
        );
        let stored = Some(pd(config.ref_price, NOW - r.below(80_000)));

        let base = check_price(
            &config,
            data.clone(),
            NOW,
            || Some(history.clone()),
            || stored.clone(),
        );
        let nav_calls = Cell::new(0u32);
        let checked = check_price_nav(
            &config,
            data,
            NOW,
            || Some(history.clone()),
            || stored.clone(),
            || {
                nav_calls.set(nav_calls.get() + 1);
                Some(nav.clone())
            },
        );
        assert_eq!(base.is_some(), checked.is_some());
        let (Some(base), Some(checked)) = (base, checked) else {
            assert_eq!(nav_calls.get(), 0, "no NAV read for an unusable price");
            continue;
        };
        assert!(nav_calls.get() <= 1);
        assert_eq!(checked.out.timestamp, base.timestamp);
        assert!(checked.out.price >= base.price, "the NAV never lowers");
        assert!(checked.out.price <= cap, "never above the cap");
        match &checked.held {
            Some((before, nav_price)) => {
                held += 1;
                assert_eq!(*before, base);
                assert_eq!(*nav_price, nav.price);
                // Held answers sit at or under ref × (1 − disagree) (so under the cap).
                assert!(
                    checked.out.price * BPS
                        <= config.ref_price * (BPS - config.disagree_bps as i128),
                    "{config:?} {checked:?}"
                );
                assert_eq!(checked.out.price, nav_line(&config, nav.price).unwrap());
            }
            None => {
                kept += 1;
                assert_eq!(checked.out, base);
            }
        }
    }
    assert!(held > 100 && kept > 100, "{held} held, {kept} kept");
}

#[test]
fn rescale_is_monotone_exact_upwards_and_floors_downwards() {
    let mut r = Rng::seeded(0x5CA1E);
    for _ in 0..5_000u32 {
        let from = r.below(19) as u32;
        let to = r.below(19) as u32;
        let p = r.below(1u64 << 62) as i128;
        let q = p + r.below(1_000_000) as i128;
        let (a, b) = (rescale(p, from, to), rescale(q, from, to));
        if let (Some(a), Some(b)) = (a, b) {
            assert!(a <= b, "monotone");
        }
        if from <= to {
            let up = rescale(p, from, to).expect("p < 2^62 times at most 1e18 fits in i128");
            assert_eq!(rescale(up, to, from), Some(p), "up then down is exact");
        } else {
            let down = rescale(p, from, to).unwrap();
            let back = rescale(down, to, from).unwrap();
            assert!(back <= p && p - back < 10i128.pow(from - to), "floors");
        }
        assert_eq!(rescale(p, from, from), Some(p));
    }
    // Overflow is None, never a wrap.
    assert_eq!(rescale(i128::MAX, 0, 1), None);
    assert_eq!(rescale(i128::MAX, 18, 0), Some(i128::MAX / 10i128.pow(18)));
    assert_eq!(rescale(-5, 3, 0), Some(0), "rounds toward zero");
}

#[test]
fn within_step_is_exact_at_the_boundary_and_monotone_in_the_step() {
    let mut r = Rng::seeded(0x57E9);
    for _ in 0..5_000u32 {
        let old = r.below(1u64 << 60) as i128 + 1;
        let step = r.below(MAX_REF_STEP_BPS as u64 + 1) as u32;
        let allowed = old * step as i128 / BPS; // floor
        assert!(within_step(old, old, step));
        assert!(within_step(old, old + allowed, step));
        assert!(within_step(old, old - allowed.min(old - 1), step));
        // One unit past the exact boundary fails unless the product divides evenly.
        if old * step as i128 % BPS != 0 || step == 0 {
            assert!(!within_step(old, old + allowed + 1, step), "{old} {step}");
        }
        if step < MAX_REF_STEP_BPS {
            assert!(within_step(old, old + allowed, step + 1));
        }
    }
    // Overflow fails closed.
    assert!(!within_step(i128::MAX, 1, 1_000));
    assert!(!within_step(1, i128::MIN, 1_000));
}

#[test]
fn fall_confirmation_is_monotone_in_the_records() {
    let env = Env::default();
    let asset = Asset::Other(symbol_short!("X"));
    let mut r = Rng::seeded(0xFA11);
    let mut flips = 0u32;
    for _ in 0..5_000u32 {
        env.cost_estimate().budget().reset_unlimited();
        let mut config = guarded();
        config.nav_asset = NavAsset::Feed(asset.clone());
        config.confirm_secs = 300 * (1 + r.below(11));
        let line = ONE;
        let n = 1 + r.below(MAX_WINDOW_RECORDS as u64);
        let mut prices = std::vec::Vec::new();
        for _ in 0..n {
            prices.push(if r.below(2) == 0 { line - 1 } else { line + 1 });
        }
        let build = |prices: &[i128]| {
            let mut v = soroban_sdk::Vec::new(&env);
            for (i, p) in prices.iter().enumerate() {
                v.push_back(pd(*p, NOW - 300 * i as u64));
            }
            v
        };
        let before = fall_confirmed(&config, &build(&prices), NOW, line);
        // Lowering any record to below the line can only confirm more.
        let i = r.below(n) as usize;
        prices[i] = line - 1;
        let after = fall_confirmed(&config, &build(&prices), NOW, line);
        assert!(!before || after, "lowering a record un-confirmed a fall");
        if !before && after {
            flips += 1;
        }
        // Every record below the line, reaching back: confirmed; none below: not.
        let all_low = std::vec![line - 1; n as usize + 12];
        assert!(fall_confirmed(&config, &build(&all_low), NOW, line));
        let all_high = std::vec![line + 1; n as usize + 12];
        assert!(!fall_confirmed(&config, &build(&all_high), NOW, line));
    }
    assert!(flips > 50, "the property saw state changes ({flips})");
}

#[test]
fn bound_price_never_exceeds_the_cap_even_at_i128_extremes() {
    let mut r = Rng::seeded(0xB0A4D);
    for _ in 0..10_000u32 {
        let mut config = random_guarded(&mut r);
        // Push the reference to the edge of what validation accepts.
        if r.below(3) == 0 {
            let limit = i128::MAX / (BPS + config.hard_band_bps as i128);
            config.ref_price = limit - r.below(1_000) as i128;
            if config.ref_price <= 0 || !validate(&config) {
                continue;
            }
        }
        let cap = cap_price(&config).unwrap();
        let price = random_price(&mut r, config.ref_price);
        let data = pd(price, NOW);
        match bound_price(&config, data.clone()) {
            None => assert!(price <= 0),
            Some(out) => {
                assert!(
                    price > 0 && out.price > 0 && out.price <= cap,
                    "{config:?} {price}"
                );
                assert_eq!(out.price, price.min(cap), "{config:?} {price}");
                assert_eq!(out.timestamp, NOW);
            }
        }
        // `storable` never stores more than the cap, nor anything above the hard band.
        if let Some(good) = storable(&config, &data, NOW) {
            assert!(good.price <= cap && good.price > 0);
            assert_ne!(band_of(&config, price), Some(Band::Above));
        }
        // A downward ref move may not undercut a fresh source price.
        if price > 0 {
            let new_ref = config.ref_price / 2 + 1;
            if let Some(cap_scaled) = new_ref.checked_mul(BPS + config.cap_bps as i128) {
                assert_eq!(
                    ref_covers_source(&config, new_ref, price),
                    price.checked_mul(BPS).is_some_and(|s| cap_scaled >= s)
                );
            }
        }
    }
}

/// A random walk of source writes, ledger time, pokes and ref moves against
/// the real contract. After every step the answer is checked against what the
/// source holds.
#[test]
fn the_contract_keeps_its_invariants_over_random_operation_sequences() {
    for seed in 1..=8u64 {
        let mut r = Rng::seeded(0xC0FF_EE00 + seed * 7_919);
        let s = setup();
        let asset = Asset::Stellar(Address::generate(&s.env));
        let cfg = AssetConfig {
            window_secs: [0, 900, 3_600][r.below(3) as usize],
            low_band_bps: [0, 2_000, 10_000][r.below(3) as usize],
            max_ref_step_bps: MAX_REF_STEP_BPS,
            ..guarded()
        };
        s.adapter.set_asset_config(&asset, &cfg);
        let mut now = NOW;
        let mut last_ts = 0u64;
        let (mut answered, mut none) = (0u32, 0u32);
        for _ in 0..250 {
            match r.below(7) {
                0 | 1 => {
                    now += r.below(1_500);
                    s.env.ledger().set_timestamp(now);
                }
                2..=4 => {
                    let live = s.adapter.asset_config(&asset).unwrap();
                    let ts = now.saturating_sub(r.below(MAX_AGE + 300)).max(last_ts);
                    let price = random_price(&mut r, live.ref_price);
                    s.source_price(&asset, price, ts);
                    last_ts = ts;
                }
                5 => {
                    let _ = s.adapter.poke(&asset);
                }
                _ => {
                    let live = s.adapter.asset_config(&asset).unwrap();
                    let bps = r.below(2_001) as i128 - 1_000;
                    let _ = s
                        .adapter
                        .try_set_ref_price(&asset, &(live.ref_price + live.ref_price * bps / BPS));
                }
            }
            let live = s.adapter.asset_config(&asset).unwrap();
            let cap = cap_price(&live).unwrap();
            let src = s.mock.lastprice(&to_mock(&asset));
            let out = s.adapter.lastprice(&asset);
            let fresh_positive = src
                .as_ref()
                .is_some_and(|d| d.price > 0 && d.timestamp <= now && now - d.timestamp <= MAX_AGE);
            assert_eq!(
                out.is_some(),
                fresh_positive,
                "seed {seed}: {src:?} {out:?}"
            );
            match out.clone() {
                None => none += 1,
                Some(out) => {
                    answered += 1;
                    let src = src.unwrap();
                    assert!(
                        out.price > 0 && out.price <= cap,
                        "seed {seed}: {out:?} cap {cap}"
                    );
                    assert!(
                        out.timestamp <= now && now - out.timestamp <= BLEND_MAX_PRICE_AGE_SECS
                    );
                    if matches!(band_of(&live, src.price), Some(Band::Inside | Band::Below)) {
                        assert_eq!(out, pd(src.price.min(cap), src.timestamp), "seed {seed}");
                    }
                }
            }
            // poke answers exactly what lastprice answers, and stores at most the cap
            // it had at that time (clamped again on every read).
            assert_eq!(s.adapter.poke(&asset), out);
            if let Some(good) = s.adapter.last_good_price(&asset) {
                assert!(good.price > 0 && good.timestamp <= now);
            }
        }
        assert!(
            answered > 20 && none > 5,
            "seed {seed}: {answered} / {none}"
        );
    }
}

#[test]
fn a_source_price_at_i128_max_is_answered_with_the_cap_and_never_traps() {
    let s = setup();
    for price in [
        i128::MAX,
        i128::MAX - 1,
        i128::MAX / BPS + 1,
        i128::MAX / BPS,
    ] {
        s.source_price(&s.ustry, price, NOW);
        assert_eq!(s.last(&s.ustry), Some(pd(CAP, NOW)), "{price}");
        assert_eq!(s.adapter.poke(&s.ustry), Some(pd(CAP, NOW)));
    }
    // A reference at the validation edge still answers.
    let edge = i128::MAX / (BPS + 5_000);
    let asset = Asset::Stellar(Address::generate(&s.env));
    s.adapter.set_asset_config(
        &asset,
        &AssetConfig {
            ref_price: edge,
            ..guarded()
        },
    );
    s.source_price(&asset, edge, NOW);
    assert_eq!(s.last(&asset), Some(pd(edge, NOW)));
    assert_eq!(
        s.adapter.try_set_asset_config(
            &Asset::Stellar(Address::generate(&s.env)),
            &AssetConfig {
                ref_price: edge + 1,
                ..guarded()
            }
        ),
        Err(Ok(AdapterError::InvalidConfig.into())),
        "one past the edge overflows the band limit"
    );
}

#[test]
fn a_ref_move_can_never_make_a_stored_price_exceed_the_new_cap() {
    let s = setup();
    s.source_price(&s.ustry, CAP, NOW);
    assert_eq!(s.adapter.poke(&s.ustry), Some(pd(CAP, NOW)));
    // With the source quiet (stale) the ref is cut by 1 % per hour, then the
    // source pumps above the band: the stored price (at the old cap) stands in,
    // but only up to the new, lower cap. (A fresh pumped source would block the
    // cut itself: `RefBelowSource`.)
    let mut now = NOW;
    let mut reference = REF;
    for _ in 0..5 {
        now += REF_INTERVAL;
        s.env.ledger().set_timestamp(now);
        reference -= reference / 100;
        s.adapter.set_ref_price(&s.ustry, &reference);
        s.source_price(&s.ustry, 100 * ONE, now);
        let cap = cap_price(&s.adapter.asset_config(&s.ustry).unwrap()).unwrap();
        let out = s.last(&s.ustry).unwrap();
        assert!(out.price > 0 && out.price <= cap, "{out:?} {cap}");
        assert!(out.price < CAP, "the old cap is gone: {out:?}");
        // A fresh pumped source now blocks lowering the ref further.
        assert_eq!(
            s.adapter
                .try_set_ref_price(&s.ustry, &(reference - reference / 100)),
            Err(Ok(AdapterError::RefBelowSource.into()))
        );
    }
}

#[test]
fn queue_and_admin_proposal_boundaries_are_inclusive_at_the_end_of_the_grace_period() {
    let s = setup();
    let next_guardian = Address::generate(&s.env);
    s.adapter.queue_guardian(&next_guardian);
    let eta = NOW + CONFIG_DELAY_SECS;
    s.env.ledger().set_timestamp(eta - 1);
    assert_eq!(
        s.adapter.try_apply_guardian(),
        Err(Ok(AdapterError::TimelockNotExpired.into()))
    );
    // Exactly eta + grace still applies; one second later it has expired.
    s.env.ledger().set_timestamp(eta + QUEUE_GRACE_SECS);
    s.adapter.apply_guardian();
    assert_eq!(s.adapter.guardian(), next_guardian);

    // The same for an admin proposal made at `eta + grace`.
    let new_admin = Address::generate(&s.env);
    let t = eta + QUEUE_GRACE_SECS;
    s.adapter.set_admin(&new_admin);
    s.env.ledger().set_timestamp(t + QUEUE_GRACE_SECS);
    s.adapter.accept_admin();
    assert_eq!(s.adapter.admin(), new_admin);

    let late = setup();
    let g = Address::generate(&late.env);
    late.adapter.queue_guardian(&g);
    late.adapter.set_admin(&g);
    late.env.ledger().set_timestamp(eta + QUEUE_GRACE_SECS + 1);
    assert_eq!(
        late.adapter.try_apply_guardian(),
        Err(Ok(AdapterError::QueuedChangeExpired.into()))
    );
    assert_eq!(
        late.adapter.try_accept_admin(),
        Err(Ok(AdapterError::QueuedChangeExpired.into()))
    );
}

#[test]
fn a_queued_config_applies_with_the_live_ref_even_after_many_ref_moves() {
    let s = setup();
    let mut cfg = tighter();
    cfg.ref_price = 7 * ONE; // ignored on apply
    s.adapter.queue_asset_config(&s.ustry, &cfg);
    let mut now = NOW;
    let mut reference = REF;
    for _ in 0..30 {
        now += REF_INTERVAL;
        s.env.ledger().set_timestamp(now);
        reference += reference / 200;
        s.adapter.set_ref_price(&s.ustry, &reference);
    }
    s.env.ledger().set_timestamp(NOW + CONFIG_DELAY_SECS);
    s.adapter.apply_asset_config(&s.ustry);
    let live = s.adapter.asset_config(&s.ustry).unwrap();
    assert_eq!(live.ref_price, reference, "the live ref survives the apply");
    assert_eq!(live.cap_bps, cfg.cap_bps);
}

#[test]
fn extend_ttl_range_never_panics_for_out_of_range_arguments() {
    let s = setup();
    s.adapter.extend_ttl_range(&0, &0);
    s.adapter.extend_ttl_range(&1, &u32::MAX);
    s.adapter.extend_ttl_range(&u32::MAX, &u32::MAX);
    s.adapter.extend_ttl_range(&100, &1);
}
