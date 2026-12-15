//! Edge cases and properties of the guard: timelock boundaries, limit
//! validation at its exact edges, malformed `admin_call` arguments, and the
//! order laws of `within` / `no_looser`.

use super::*;
use crate::{no_looser, within, SCALAR_7};

fn limit(c: u32, l: u32, cap: i128) -> ReserveLimit {
    ReserveLimit {
        max_c_factor: c,
        max_l_factor: l,
        max_supply_cap: cap,
    }
}

#[test]
fn the_pool_admin_queue_opens_at_eta_and_closes_after_the_grace_period() {
    let s = setup();
    let next = Address::generate(&s.env);
    s.guard.queue_pool_admin(&next);
    let eta = NOW + POOL_ADMIN_DELAY_SECS;
    s.env.ledger().set_timestamp(eta - 1);
    assert_eq!(
        s.guard.try_apply_pool_admin(),
        Err(Ok(GuardError::TimelockNotExpired.into()))
    );
    // The last second of the grace period still applies.
    s.env.ledger().set_timestamp(eta + GRACE_SECS);
    s.guard.apply_pool_admin();
    assert_eq!(s.guard.queued_pool_admin(), None);

    let late = setup();
    let next = Address::generate(&late.env);
    late.guard.queue_pool_admin(&next);
    late.env.ledger().set_timestamp(eta + GRACE_SECS + 1);
    assert_eq!(
        late.guard.try_apply_pool_admin(),
        Err(Ok(GuardError::QueuedChangeExpired.into()))
    );
    // An expired entry is still cancellable.
    late.guard.cancel_pool_admin(&late.guardian);
    assert_eq!(late.guard.queued_pool_admin(), None);
}

#[test]
fn a_limit_queue_opens_at_eta_and_closes_after_the_grace_period() {
    let s = setup();
    let mut looser = rwa_limit();
    looser.max_supply_cap = 200_000;
    s.guard.queue_reserve_limit(&s.rwa, &looser);
    let eta = NOW + LIMIT_DELAY_SECS;
    s.env.ledger().set_timestamp(eta - 1);
    assert_eq!(
        s.guard.try_apply_reserve_limit(&s.rwa),
        Err(Ok(GuardError::TimelockNotExpired.into()))
    );
    s.env.ledger().set_timestamp(eta + GRACE_SECS + 1);
    assert_eq!(
        s.guard.try_apply_reserve_limit(&s.rwa),
        Err(Ok(GuardError::QueuedChangeExpired.into()))
    );
    assert_eq!(
        s.guard.reserve_limit(&s.rwa),
        Some(rwa_limit()),
        "unchanged"
    );
    s.env.ledger().set_timestamp(eta + GRACE_SECS);
    s.guard.apply_reserve_limit(&s.rwa);
    assert_eq!(s.guard.reserve_limit(&s.rwa), Some(looser));
}

#[test]
fn tightening_a_limit_drops_a_queued_looser_one() {
    let s = setup();
    let mut looser = rwa_limit();
    looser.max_c_factor = 9_000_000;
    s.guard.queue_reserve_limit(&s.rwa, &looser);
    assert!(s.guard.queued_reserve_limit(&s.rwa).is_some());
    let mut tighter = rwa_limit();
    tighter.max_c_factor = 7_000_000;
    s.guard.set_reserve_limit(&s.rwa, &tighter);
    assert_eq!(s.guard.queued_reserve_limit(&s.rwa), None);
    s.env.ledger().set_timestamp(NOW + LIMIT_DELAY_SECS);
    assert_eq!(
        s.guard.try_apply_reserve_limit(&s.rwa),
        Err(Ok(GuardError::NothingQueued.into())),
        "the dropped queue cannot loosen the limit again"
    );
    assert_eq!(s.guard.reserve_limit(&s.rwa), Some(tighter));
}

#[test]
fn limits_are_validated_at_their_exact_edges() {
    let s = setup();
    let fresh = Address::generate(&s.env);
    // 1e7 is 100 %: allowed. One more is not.
    s.guard
        .set_reserve_limit(&fresh, &limit(SCALAR_7, SCALAR_7, i128::MAX));
    let invalid = Err(Ok(GuardError::InvalidLimit.into()));
    assert_eq!(
        s.guard
            .try_set_reserve_limit(&fresh, &limit(SCALAR_7 + 1, 0, 0)),
        invalid
    );
    assert_eq!(
        s.guard
            .try_set_reserve_limit(&fresh, &limit(0, SCALAR_7 + 1, 0)),
        invalid
    );
    assert_eq!(
        s.guard.try_set_reserve_limit(&fresh, &limit(0, 0, -1)),
        invalid
    );
    assert_eq!(
        s.guard
            .try_queue_reserve_limit(&fresh, &limit(SCALAR_7 + 1, 0, 0)),
        invalid
    );
    assert_eq!(
        s.guard.try_queue_reserve_limit(&fresh, &limit(0, 0, -1)),
        invalid
    );
    // Zero everywhere is the tightest limit and is always allowed.
    s.guard.set_reserve_limit(&fresh, &limit(0, 0, 0));
    assert_eq!(s.guard.reserve_limit(&fresh), Some(limit(0, 0, 0)));
}

#[test]
fn queue_set_reserve_is_exact_at_each_limit_edge() {
    let s = setup();
    let qsr = Symbol::new(&s.env, "queue_set_reserve");
    // Exactly at the limit passes, and so does zero.
    s.guard.admin_call(
        &qsr,
        &queue_reserve_args(&s.env, &s.rwa, rwa_reserve(8_000_000, 100_000)),
    );
    s.guard
        .admin_call(&qsr, &queue_reserve_args(&s.env, &s.rwa, rwa_reserve(0, 0)));
    // One over, field by field.
    for (c, l, cap) in [
        (8_000_001, 0, 100_000),
        (8_000_000, 1, 100_000),
        (8_000_000, 0, 100_001),
        (u32::MAX, u32::MAX, i128::MAX),
    ] {
        let mut config = rwa_reserve(c, cap);
        config.l_factor = l;
        assert_eq!(
            s.guard
                .try_admin_call(&qsr, &queue_reserve_args(&s.env, &s.rwa, config))
                .err(),
            Some(Ok(GuardError::ReserveOverLimit.into())),
            "{c} {l} {cap}"
        );
    }
}

#[test]
fn malformed_queue_set_reserve_arguments_are_refused_not_passed_through() {
    let s = setup();
    let qsr = Symbol::new(&s.env, "queue_set_reserve");
    let bad = Some(Ok(GuardError::BadReserveArgs.into()));
    let none: Vec<Val> = Vec::new(&s.env);
    assert_eq!(s.guard.try_admin_call(&qsr, &none).err(), bad);
    // Three arguments: an extra one a looser pool version might read.
    let mut three = queue_reserve_args(&s.env, &s.rwa, rwa_reserve(1, 1));
    three.push_back(true.into_val(&s.env));
    assert_eq!(s.guard.try_admin_call(&qsr, &three).err(), bad);
    // Swapped and mistyped arguments.
    let swapped = vec![
        &s.env,
        rwa_reserve(1, 1).into_val(&s.env),
        s.rwa.clone().into_val(&s.env),
    ];
    assert_eq!(s.guard.try_admin_call(&qsr, &swapped).err(), bad);
    let wrong = vec![
        &s.env,
        s.rwa.clone().into_val(&s.env),
        7u32.into_val(&s.env),
    ];
    assert_eq!(s.guard.try_admin_call(&qsr, &wrong).err(), bad);
    assert!(!s.pool.has_queued(&s.rwa));
}

#[test]
fn propose_admin_is_refused_through_admin_call_whatever_its_arguments() {
    let s = setup();
    let propose = Symbol::new(&s.env, "propose_admin");
    let attacker = Address::generate(&s.env);
    for args in [
        vec![&s.env, attacker.into_val(&s.env)],
        Vec::<Val>::new(&s.env),
    ] {
        assert_eq!(
            s.guard.try_admin_call(&propose, &args).err(),
            Some(Ok(GuardError::PoolAdminViaQueue.into()))
        );
    }
    assert_eq!(s.pool.get_admin(), s.guard.address);
}

#[test]
fn pausing_is_idempotent_and_never_touches_a_frozen_pool() {
    let s = setup();
    assert_eq!(s.guard.pause_borrowing(&s.guardian), STATUS_ADMIN_ON_ICE);
    assert_eq!(s.guard.pause_borrowing(&s.guardian), STATUS_ADMIN_ON_ICE);
    assert_eq!(s.guard.pause_borrowing(&s.multisig), STATUS_ADMIN_ON_ICE);
    // The admin freezes the pool (3): the guardian leaves it alone.
    let set_status = Symbol::new(&s.env, "set_status");
    s.guard
        .admin_call(&set_status, &vec![&s.env, 3u32.into_val(&s.env)]);
    assert_eq!(s.guard.pause_borrowing(&s.guardian), 3);
    assert_eq!(s.pool.get_config().status, 3);
    s.guard
        .admin_call(&set_status, &vec![&s.env, 0u32.into_val(&s.env)]);
    assert_eq!(s.pool.get_config().status, 0);
}

#[test]
fn a_guard_admin_transfer_drops_what_the_old_admin_queued() {
    let s = setup();
    let other = Address::generate(&s.env);
    s.guard.queue_pool_admin(&other);
    let looser = ReserveLimit {
        max_supply_cap: rwa_limit().max_supply_cap + 1,
        ..rwa_limit()
    };
    s.guard.queue_reserve_limit(&s.rwa, &looser);
    assert!(s.guard.queued_pool_admin().is_some());
    assert!(s.guard.queued_reserve_limit(&s.rwa).is_some());

    let next = Address::generate(&s.env);
    s.guard.set_admin(&next);
    s.guard.accept_admin();

    assert_eq!(s.guard.queued_pool_admin(), None);
    assert_eq!(s.guard.queued_reserve_limit(&s.rwa), None);
    // The limit in force is untouched.
    assert_eq!(s.guard.reserve_limit(&s.rwa), Some(rwa_limit()));
}

#[test]
fn the_guard_admin_proposal_is_inclusive_at_the_grace_boundary() {
    let s = setup();
    let next = Address::generate(&s.env);
    s.guard.set_admin(&next);
    s.env.ledger().set_timestamp(NOW + GRACE_SECS);
    s.guard.accept_admin();
    assert_eq!(s.guard.admin(), next);

    let late = setup();
    let next = Address::generate(&late.env);
    late.guard.set_admin(&next);
    late.env.ledger().set_timestamp(NOW + GRACE_SECS + 1);
    assert_eq!(
        late.guard.try_accept_admin(),
        Err(Ok(GuardError::QueuedChangeExpired.into()))
    );
    assert_eq!(
        late.guard.try_cancel_pool_admin(&next),
        Err(Ok(GuardError::NotAuthorized.into())),
        "a pending admin has no rights before accepting"
    );
}

#[test]
fn extend_ttl_is_callable_by_anyone_and_leaves_limits_intact() {
    let s = setup();
    s.guard.extend_ttl();
    assert_eq!(s.guard.reserve_limit(&s.rwa), Some(rwa_limit()));
}

#[test]
fn limit_order_laws_hold_for_random_limits_and_configs() {
    let mut x: u64 = 0x6A4D_0018;
    let mut next = move || {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        x
    };
    // Few distinct values, so that the laws are exercised on ties too.
    let gen_limit = |next: &mut dyn FnMut() -> u64| {
        limit(
            (next() % 4) as u32 * 3_000_000,
            (next() % 4) as u32 * 3_000_000,
            (next() % 4) as i128 * 1_000,
        )
    };
    let (mut chains, mut within_count) = (0u32, 0u32);
    for _ in 0..20_000 {
        let (a, b, c) = (
            gen_limit(&mut next),
            gen_limit(&mut next),
            gen_limit(&mut next),
        );
        assert!(no_looser(&a, &a), "reflexive");
        if no_looser(&a, &b) && no_looser(&b, &a) {
            assert_eq!(a, b, "antisymmetric");
        }
        if no_looser(&a, &b) && no_looser(&b, &c) {
            assert!(no_looser(&a, &c), "transitive");
            chains += 1;
        }
        // A config within the tighter limit is within the looser one.
        let config = ReserveConfig {
            c_factor: (next() % 4) as u32 * 3_000_000,
            l_factor: (next() % 4) as u32 * 3_000_000,
            supply_cap: (next() % 4) as i128 * 1_000,
            ..rwa_reserve(0, 0)
        };
        if no_looser(&a, &b) && within(&config, &a) {
            assert!(within(&config, &b));
            within_count += 1;
        }
    }
    assert!(
        chains > 100 && within_count > 100,
        "{chains} / {within_count}"
    );
}

#[test]
fn a_proposal_already_made_to_the_pool_can_be_withdrawn_by_the_guardian_or_the_admin() {
    for caller in ["guardian", "multisig"] {
        let s = setup();
        let next = Address::generate(&s.env);
        s.guard.queue_pool_admin(&next);
        s.env.ledger().set_timestamp(NOW + POOL_ADMIN_DELAY_SECS);
        s.guard.apply_pool_admin();
        // `next` is now the pool's pending admin and Blend has no cancel call.
        let by = if caller == "guardian" {
            s.guardian.clone()
        } else {
            s.multisig.clone()
        };
        let stranger = Address::generate(&s.env);
        assert_eq!(
            s.guard.try_cancel_pool_admin_proposal(&stranger),
            Err(Ok(GuardError::NotAuthorized.into()))
        );
        s.guard.cancel_pool_admin_proposal(&by);
        assert_eq!(
            s.env.events().all(),
            [crate::PoolAdminProposalCancelled { by }.to_xdr(&s.env, &s.guard.address)]
        );
        // Whoever accepts now is the guard itself: the admin did not move.
        s.pool.accept_admin();
        assert_eq!(s.pool.get_admin(), s.guard.address);
    }
}

#[test]
fn an_admin_change_drops_a_queued_limit_of_an_asset_the_pool_does_not_list_yet() {
    let s = setup();
    let unlisted = Address::generate(&s.env);
    s.guard
        .queue_reserve_limit(&unlisted, &limit(SCALAR_7, SCALAR_7, i128::MAX));
    s.guard
        .queue_reserve_limit(&s.rwa, &limit(9_000_000, 0, 200_000));
    let next = Address::generate(&s.env);
    s.guard.set_admin(&next);
    s.guard.accept_admin();
    assert_eq!(s.guard.queued_reserve_limit(&unlisted), None);
    assert_eq!(s.guard.queued_reserve_limit(&s.rwa), None);
    s.env.ledger().set_timestamp(NOW + LIMIT_DELAY_SECS);
    assert_eq!(
        s.guard.try_apply_reserve_limit(&unlisted),
        Err(Ok(GuardError::NothingQueued.into()))
    );
}

#[test]
fn the_queued_asset_list_follows_apply_cancel_and_an_immediate_set() {
    let s = setup();
    let a = Address::generate(&s.env);
    s.guard.queue_reserve_limit(&a, &limit(1, 1, 1));
    s.guard.queue_reserve_limit(&a, &limit(2, 2, 2));
    s.guard.cancel_reserve_limit(&s.guardian, &a);
    // Nothing left to drop; an admin change must not trip over a stale entry.
    let next = Address::generate(&s.env);
    s.guard.set_admin(&next);
    s.guard.accept_admin();
    assert_eq!(s.guard.admin(), next);
}

#[test]
fn the_guard_admin_cannot_become_the_adapters_guardian() {
    let s = setup();
    s.guard.set_admin(&s.guardian);
    assert_eq!(
        s.guard.try_accept_admin(),
        Err(Ok(GuardError::SameAdminAndGuardian.into()))
    );
    assert_eq!(s.guard.admin(), s.multisig);
}
