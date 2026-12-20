# AegisFi governance

Who can change what in an AegisFi-protected Blend v2 pool, how fast, and what
to do when a key is lost or abused. Every claim about the adapter refers to
`contracts/aegis-adapter/src/lib.rs`; Blend facts are in `docs/INTERFACES.md`.

**Testnet only.** This document describes the setup the scripts build and the
setup we would require from a pilot. Nothing here is deployed on mainnet.

## 1. Roles

| Role | Holder (testnet) | Recommended for a pilot |
| --- | --- | --- |
| Adapter admin | 2-of-3 multisig account (`MULTISIG_ADMIN_ACCOUNT`), master weight 0 | M-of-N multisig, N ≥ 3, signers on separate devices and people, M ≥ 2 |
| Adapter guardian | Single key (`GUARDIAN_SECRET`), separate from the admin | A hot key held by an on-call operator, never one of the admin signers |
| Pool admin | The pool guard contract (`contracts/pool-guard`, D15), whose admin is the multisig (scripts) / the user's wallet (web demo) | The pool guard, admin an M-of-N multisig, same rules as the adapter admin |
| RWA issuer / SAC admin | The mock RWA issuer key | The issuer; outside AegisFi's control |
| Mock oracle admin | The deploy key (`ADMIN_SECRET`) | Not used: mainnet reads Reflector Pulse |

Soroban checks a classic account's `require_auth` against its **medium**
threshold (soroban-env-host 30.0.1 `auth.rs:106-109`). The multisig sets all
three thresholds to M, so every adapter admin action needs M signatures.

## 2. What each role can do

### Adapter admin

| Action | Function | Delay |
| --- | --- | --- |
| First config of a new asset | `set_asset_config` | Immediate. Until then the asset returns `None` (D3), so no pool can use it |
| Change a configured asset's config | `queue_asset_config` → `apply_asset_config` | **7 days** (`CONFIG_DELAY_SECS`); anyone may apply after the ETA |
| Move `ref_price` down | `set_ref_price` (signed by the **ref updater**, D14, D16) | Immediate, in one call, as far as the fresh source price allows: the new cap `ref × (1 + cap)` may not fall below it (`RefBelowSource`). Without a fresh source price, one `max_ref_step_bps` step per interval. Never for a Fixed asset (`FixedRefLocked`) |
| Move `ref_price` up a little | `set_ref_price` (signed by the **ref updater**, D13) | Immediate, at most `max_ref_step_bps` (≤ 1,000 bps, `MAX_REF_STEP_BPS`; default 50) of the current ref, at most once per `min_ref_interval_secs` (≥ 1 h, `MIN_REF_INTERVAL_SECS`; default 1 h) per asset. Both limits are part of the asset config, so they change only through the 7-day queue |
| Move `ref_price` up a lot | `queue_asset_config` | 7 days |
| Replace the source oracle | `queue_source_oracle` → `apply_source_oracle` | 7 days; the new source must report the same `decimals()` |
| Replace the guardian | `queue_guardian` → `apply_guardian` | 7 days; the guardian cannot cancel its own replacement |
| Replace the ref updater | `queue_ref_updater` → `apply_ref_updater` | 7 days; admin or guardian can cancel. Until one is applied the ref updater is the current admin |
| Remove the ref updater | `revoke_ref_updater(caller)` (admin or guardian, D16) | Immediate; the admin signs ref steps until a new one is applied |
| A queued item that was not applied | — | Expires 7 days after its ETA (`QueuedChangeExpired`); a queued config is applied with the live ref (a Guarded asset) or fails if the ref moved since (`QueuedChangeStale`, a Fixed asset) (D16, amended 2026-12-12) |
| Stop / restart new borrowing | pool guard `pause_borrowing` / `admin_call(set_status, [0])` | Immediate. The adapter has no pause (D15) |
| Hand over the admin role | `set_admin` (propose) → `accept_admin` (by the new admin) | Two steps (D6) |

The admin **cannot**: upgrade the wasm (there is no upgrade function), change
an asset's `decimals`, or change the oracle a Blend pool reads (Blend stores it
once, at pool creation).

### Adapter guardian

The guardian exists to act faster than M signers can gather, but only in the
direction of *less* risk:

- `pause_borrowing(guardian)` on the pool guard: an active pool goes to
  status 2 (admin on-ice). Blend then refuses new borrowing (`#1206`), while
  liquidations, repayment, supply and withdrawals keep running
  (`docs/INTERFACES.md` §24.1). A pool already on ice or frozen is left alone.
- `cancel_asset_config`, `cancel_source_oracle`, `cancel_ref_updater`: drop a
  queued change.
- `revoke_ref_updater(guardian)`: remove a ref updater whose key is suspected (D16).
- `cancel_pool_admin` on the pool guard: drop a queued move of the pool's admin (D16).
- `cancel_pool_admin_proposal` on the pool guard (admin or guardian): withdraw a move already proposed to the pool, before the new admin accepts.
- `nav_off(guardian, asset)`: switch an asset's NAV check off at once (D17).
  Falls then pass at once again, as in D16. Turning it back on needs the
  admin's 7-day config queue. `cancel_nav_oracle`: drop a queued NAV oracle change.
  It also ends that asset's D19 standby (`fallback_secs` → 0).
- On the pool guard (D18): `cancel_reserve_limit` drops a queued looser reserve
  limit; `cancel_queued_reserve` cancels a reserve change queued in the pool.

It cannot configure assets, set or loosen reserve limits, move `ref_price`, set the pool active again, lift
an admin freeze, touch the admin handover, or **cancel its own replacement**
(`cancel_guardian` is admin only). The pool guard reads the guardian from the
adapter, so replacing it there (7-day queue) replaces it in the pool guard too.

**The adapter has no pause (D15).** An oracle `None` makes Blend revert
liquidations too, so nothing the guardian does can make the adapter go silent.
Stop borrowing when the price cannot be trusted (source compromised, a USDC
de-peg, the admin key suspected); liquidations keep running either way.

### Pool admin (Blend)

Reserve changes go through `queue_set_reserve` + `set_reserve` with Blend's
**7-day** lock once the pool has left status 6. After the lock the pool admin
can raise the RWA reserve's `c_factor` and `supply_cap`, and with them
`B_max = supply_cap × p_cap × c_factor`. **The B_max bound therefore depends on
the pool admin as much as on the adapter admin.** The pool admin can also set
the pool status (on-ice / frozen) and update `backstop_take_rate`,
`max_positions` and `min_collateral`. In the scripts' setup the pool admin is
the pool guard: every one of these goes through `admin_call`, signed by the
multisig, and its event carries the arguments, so the monitor sees a queued
`c_factor` or `supply_cap` raise (`POOL_RESERVE_CHANGE`) seven days before it
applies. The guardian can only put an active pool on ice. Moving the pool's
admin away from the guard goes only through `queue_pool_admin` (7 days, the
guardian can cancel); `admin_call(propose_admin)` is refused (D16).

**Reserve limits (D18).** The pool guard holds a limit per reserve
(`max_c_factor`, `max_l_factor`, `max_supply_cap`) and refuses
`admin_call(queue_set_reserve)` above it or for an asset without one. A limit
tightens at once (`set_reserve_limit`) and loosens only through its own 7-day
queue (`queue_reserve_limit` → `apply_reserve_limit`), which the guardian can
cancel. Raising B_max therefore takes two queues, 14 days, both visible and
both vetoable. On Templar Precept reserves cannot be changed at all after
activation (`docs/architecture/PRECEPT.md`).

### Issuer / SAC admin

Outside AegisFi's control, and modelled as a jump risk: the SAC admin can
`set_authorized(pool, false)` (every RWA transfer in or out of the pool stops)
or `clawback` from the pool. The risk engine sizes `supply_cap` so that a
permanent freeze of B_max is covered by the backstop
(`backstopMultiple`, `docs/INTERFACES.md` §20.3).

## 3. Procedures

### 3.1 Routine NAV update

1. The issuer publishes a new NAV.
2. NAV fell: the ref updater sets the new ref in one call (D14), as long as
   the new cap stays at or above the live source price (D16). If the source is
   stale, lower it one step per interval; if the source itself is above the
   real NAV, fix the source first. NAV rose: it steps the ref up by at most
   `max_ref_step_bps`, one step per `min_ref_interval_secs` (50 bps per hour by
   default; a fall restarts the interval).
3. For a rise too large to step through: queue a config with the new
   `ref_price` and apply it after 7 days.
   During the wait the cap still bounds the price; if the NAV moved up past the
   hard band, the adapter answers the last good price (window or stored, at
   most 24 h old), then the cap (D15, the `nav-move` simulator scenario). It
   never stops answering.
4. Log the transaction hash and the issuer's NAV source.

### 3.2 Parameter change

Run the analyzer and risk engine again, review the report, queue the new
config, announce the ETA, apply after 7 days. Anyone (including the guardian)
watching the queue can raise an objection; the guardian can cancel.

### 3.3 Incident: suspicious price or source

1. Guardian: `pause_borrowing(guardian)` on the pool guard (pool on ice).
2. Admin signers investigate. If the source is bad: queue a new source oracle
   (7 days) and keep the pool on ice; if the price was a real move: set it
   active again with `admin_call(set_status, [0])`.
3. Post-mortem in the repository.

### 3.4 Incident: a key is compromised

| Key | Damage possible at once | Response |
| --- | --- | --- |
| Guardian | Put the pool on ice (no new borrowing; liquidations go on), cancel queued config, source, ref-updater and pool-admin changes, revoke the ref updater | Admin queues a new guardian (7 days; the old one cannot cancel it) and sets the pool active again after each on-ice call |
| Ref updater | Walk an RWA ref up by `max_ref_step_bps` per interval; cut it down only as far as the live source allows. No Fixed asset (D16) | Admin or guardian calls `revoke_ref_updater` at once |
| One admin signer (< M) | None | Remove the signer from the multisig (needs the high threshold = M) |
| M admin signers | `set_ref_price` while no separate ref updater is applied (with the D16 limits); any pool admin call through the pool guard, reserve changes behind Blend's 7-day lock; queueing anything (visible 7 days ahead) | Guardian cancels every queued change as it appears; move liquidity out of the pool; the pool's oracle cannot be changed, so a new pool may be needed |
| Pool admin (M signers) | Queue reserve changes (7 days) | Lenders withdraw within the lock |

### 3.5 Rotation

- Admin: `set_admin(new)` by the current multisig, then `accept_admin()` signed
  by the new one. Verify `admin()` and `pending_admin() = None` afterwards.
- Guardian: `queue_guardian` + `apply_guardian` after 7 days.

### 3.6 Incident: the source oracle fails (D3, controlled recovery)

There is no automatic backup source: a second oracle the adapter falls back to
is multi-source pricing, out of scope in this version, and it would be a new
adapter wasm and so a new pool (the pool's oracle is immutable). Recovery is
manual and timelocked:

1. Signs: `SOURCE_GAPS` (records skipped), `SOURCE_AGING`, then
   `SOURCE_STALE` / `SOURCE_NO_PRICE` / `SOURCE_READ_FAILED` and
   `ADAPTER_PRICE_NONE` (Blend reverts every call that prices the asset),
   `NONE_STREAK` after 15 min.
2. Guardian: `pause_borrowing(guardian)` on the pool guard. Supply, repay and
   non-collateral withdrawals keep working; borrowing, collateral withdrawal and
   liquidations of the asset wait for a price.
3. If the source recovers by itself: nothing else to do; set the pool active
   again (`admin_call(set_status, [0])`, multisig) once `pnpm status` is clean.
4. If not: admin signers `queue_source_oracle(new)`. The new source must have
   the same `decimals()` and the same `base()` (D16, `InvalidSourceBase`) and
   must price every configured asset. Check it with `pnpm status --adapter`
   against a scratch adapter first. After 7 days anyone calls
   `apply_source_oracle`; every stored last good price is cleared, so the keeper
   must poke once before a pump can fall back to anything but the cap.
5. Reopen borrowing only when the new source has run for at least one window
   (`window_secs`) without `SOURCE_GAPS`.

**With the D19 standby** (asset has a NAV check and `fallback_secs > 0`): the
adapter keeps answering from the last poked price, bounded by a fresh NAV, for
at most `fallback_secs` after that poke (`SOURCE_STANDBY`, `PRICE_STANDBY`).
Liquidations and collateral withdrawals keep working, but the answer cannot
see a fall during the outage, so step 2 (pause borrowing) is still the first
move; the standby only buys time for steps 3–4. If the NAV moves far below the
stored price, or the standby runs out, the adapter answers `None` as before.
Ending the standby early: `nav_off(guardian, asset)`.

### 3.7 Incident: USDC loses its peg (D2)

The adapter keeps answering USDC at its fixed $1 (D2). There is no alternative
price for a Fixed asset: switching it to a market price would let a push on
USDC lower every debt (the reason for D2), and the fixed price changes only
through the 7-day queue (D16).

1. `FIXED_PEG_DRIFT` (warning, outside 0.995–1.005): watch, no action.
2. `FIXED_PEG_BREAK` (alert, outside 0.99–1.01 for a quote under 1 h old):
   if it lasts beyond a few readings, the guardian puts the pool on ice so no
   new USDC is borrowed against collateral valued in a $1 that is not $1.
3. If USDC trades below peg for days: queue a config with the new fixed price
   (7 days) or wind the pool down. Lenders bear the de-peg either way; the
   pool's B_max in dollars moves with it.
4. `FIXED_PEG_MARKET_BREAK` (alert): the independent market, not the source oracle, says USDC is outside 0.99–1.01. The counter is another USD stablecoin, so first check which of the two moved, then treat it like step 2. `FIXED_PEG_SOURCE_DISAGREE` (warning) means the source and the market differ by over 100 bps inside the band: fix the source or the market read before relying on either.
5. `FIXED_PEG_UNMONITORED`: the source has no fresh USDC quote, so the peg is
   not watched. Fix the monitoring before relying on the alerts above.

### 3.8 Incident: a sudden drop (D12)

A fall passes through the adapter at once (D14); nothing on chain holds it.
The monitor reads the source's last 12 records and, when
`AEGIS_MONITOR_MARKETS` names the asset's market (`LABEL=CODE:ISSUER/CODE:ISSUER`,
counter a USD stablecoin, read on `HORIZON_URL`), the last hour's traded volume.

- `DROP_ON_THIN_VOLUME` (alert): one record fell by ≥ 5% on under $10,000 of
  trades: likely a push. Guardian: `pause_borrowing` (stops new borrowing at
  the low price). Liquidations already run at it and cannot be stopped without
  stopping the price, which D12/D14 rule out.
- `SUDDEN_DROP` (alert without volume data, warning on real volume): compare
  with the issuer's NAV; if the NAV fell, lower `ref_price` (§3.1).

### 3.9 Incident: a fall held at the NAV line (D17)

The source fell below `min(NAV, ref) × (1 − disagree)` and fewer than ⅔ of the
last `confirm_secs` of records are below that line, so the adapter answers the
line (`PRICE_UNCONFIRMED`, event `price_unconfirmed`). Liquidations wait.

1. Compare the market (Horizon trades, other venues) with the issuer's NAV.
2. **A push** (thin volume, NAV unchanged, issuer quiet): do nothing on the
   adapter. The hold ends by itself when the push stops; if it lasts, the
   attacker pays for every record. Consider `pause_borrowing` so nobody
   borrows against the line.
3. **A real fall the NAV has not caught up with** (issuer event, redemption
   halted, NAV feed lagging): the hold ends by itself after ⅔ of
   `confirm_secs` (≈ 40 min at 300 s records). If waiting costs more, the
   guardian calls `nav_off(guardian, asset)`: falls pass at once (D16).
   Re-enable through `queue_asset_config` once the NAV feed is right again.
4. **The NAV feed is wrong** (RedStone remapped or upgraded the feed,
   `NAV_DIVERGENCE` with an unchanged market): `nav_off`, and the admin queues
   a NAV oracle removal or replacement (`queue_nav_oracle`, 7 days).

### 3.10 Incident: a reserve is above its limit (D18)

`RESERVE_OVER_LIMIT` means the pool's live reserve config exceeds the guard's
limit; `RESERVE_NO_LIMIT` that a reserve has none. Neither can come from
`admin_call` (it refuses both), so the change came from elsewhere: a pool
whose admin is not the guard, or a reserve queued before the guard took over
and applied after (`set_reserve` is permissionless once unlocked).

1. Check the pool's admin (`get_admin`): if it is not the guard, treat it as
   §3.4 (key compromise) for the pool admin.
2. Guardian: `pause_borrowing`. B_max is no longer bound by the limit.
3. Admin (multisig): queue a reserve change back within the limit
   (`admin_call(queue_set_reserve)`), or give the reserve a limit
   (`set_reserve_limit` works at once only for an asset not yet in the pool,
   otherwise `queue_reserve_limit`).
4. Reopen borrowing after the change applies and `pnpm status` is clean.

### 3.11 Incident: the keeper is silent

`KEEPER_SILENT` means no round has finished for 30 min (the default round is
5 min) or the last one failed. Nothing is wrong on chain yet: `poke` is the only
thing that stores the last good price (D16), so what ages is the protection
against a pump held past the window, not borrowing itself.

1. Read the keeper log. A network or RPC error: wait for the next round, or
   change `RPC_URL`. A `poke failed`: read the error (a funded keeper account
   is needed only for fees).
2. Restart it (`pnpm keeper`, or the service). `pnpm keeper --once` runs one
   round and writes the heartbeat, which clears the alert at the next poll.
3. If the keeper cannot be started within the hour: any other funded account
   can run `poke(asset)` by hand (no auth), so a second keeper is a copy of the
   command with another `KEEPER_SECRET`.
4. If it lasts and a pump is in progress (`PRICE_ABOVE_BAND`, `ABOVE_HARD_BAND`):
   guardian `pause_borrowing` first (§3.3).

## 4. Monitoring

**Continuous monitor.** `pnpm monitor` (`scripts/testnet/src/monitor.ts`,
read-only, testnet) polls every 60 s (`--interval`, `AEGIS_MONITOR_INTERVAL_SECS`)
and notifies on stdout, in a JSONL log and, if `AEGIS_MONITOR_WEBHOOK_URL` is
set, to a Slack or Discord webhook, and to Telegram and PagerDuty when their
environment variables are set (`docs/operations/RUNBOOK.md` §2):

- a status finding (table below) that opens, escalates or clears; an open
  alert is repeated every 6 h;
- `NONE_STREAK` (alert): the adapter has returned `None` for 15 min;
- `SUSTAINED_DEVIATION` (warning): the source has been beyond the cap from
  `ref_price` for 1 h (NAV moved and ref is behind, or a push);
- every adapter event since the last poll (`asset_config_queued`,
  `asset_config_cancelled`, `ref_price_set`, `ref_updater_set`, `admin_proposed`,
  `price_below_band` (D14: at most one `PRICE_BELOW_BAND` warning per asset per hour, with the count and the lowest price),
  `price_above_band` (D15: at most one `PRICE_ABOVE_BAND` alert per asset per hour, with the highest price and what the adapter answered),
  `price_unconfirmed` (D17: at most one `PRICE_UNCONFIRMED` alert per asset per hour), `price_standby` (D19: at most one `PRICE_STANDBY` alert per asset per hour), `nav_switched_off`, `nav_oracle_*`,
  `admin_set`, `source_oracle_*`, `guardian_*`), so a change that is queued and
  cancelled between two polls is still seen;
- parameter changes between polls: adapter config, `ref_price`, admin,
  guardian, source, pool status and oracle, reserve `c_factor`, `l_factor`,
  `supply_cap`, `enabled`;
- `MONITOR_READ_FAILING` (alert) after 3 failed reads in a row;
- `KEEPER_SILENT` when `--keeper-heartbeat` (or `AEGIS_KEEPER_HEARTBEAT_FILE`)
  names the keeper's heartbeat file: an alert when its last round finished
  more than 30 min ago (`--keeper-max-silence`) or the file is missing, a
  warning when the last round needed attention (§3.11).

It keeps its state in `scripts/testnet/deployments/monitor-state.local.json`,
so a restart does not repeat what was already sent. Run it under a process
manager (Task Scheduler at log-on, pm2, systemd) or call `pnpm monitor --once`
from a scheduler every few minutes (exit 1 while an alert is open). It cannot
tell anyone that it has itself stopped: point a dead man's switch at it too
(`docs/operations/RUNBOOK.md` §3), or the JSONL log and the channels going quiet for
longer than usual is the only sign. The keeper is watched by the monitor
through its heartbeat; the monitor by an external ping.

**One-shot status check.** `pnpm status` (`scripts/testnet/src/status.ts`,
read-only, testnet) reads the state those events change and says what it means
now. It exits 0 when nothing is above a warning, 1 on an alert, 2 when it
could not read. It keeps no history and sends nothing; the monitor above does.

| Code | Severity | Meaning, and the procedure |
| --- | --- | --- |
| `ADAPTER_PRICE_NONE`, `SOURCE_STALE`, `SOURCE_NO_PRICE` | alert | Blend reverts borrowing, collateral withdrawal and liquidations for the asset. Check the source (§3.3) |
| `ABOVE_HARD_BAND` | alert | Source above the hard band: the adapter answers the last good price or the cap, never `None` (D15). Manipulation or a NAV move (§3.1, §3.3) |
| `PRICE_CLAMPED`, `WINDOW_FALLBACK` | warning | The adapter is bounding the price. If it lasts, compare with the NAV (§3.1) |
| `BELOW_LOW_BAND` | warning | The source is below the lower alert line and passes through (D14): liquidations run at it. A real fall: lower `ref_price`; otherwise a downward push (§3.1, §3.3) |
| `FIXED_PEG_BREAK` | alert | The source prices a Fixed asset (USDC) outside 0.99–1.01 × its fixed price; the adapter still answers the fixed price (D2). If it lasts: stop new borrowing (pool guard) and review the fixed price (§3.3) |
| `BORROWABLE_NOT_FIXED` | warning | A borrowable reserve is not priced Fixed: B_max is exact only on Fixed debt (D2) |
| `FIXED_PEG_UNMONITORED` | info | No source price for a Fixed asset, so its peg is not watched |
| `FIXED_PEG_MARKET_BREAK` | alert | An independent market (`AEGIS_MONITOR_PEG_MARKETS`) prices a Fixed asset outside 0.99–1.01 × its fixed price, whatever the source says (§3.7) |
| `FIXED_PEG_SOURCE_DISAGREE` | warning | The source and the independent market differ by more than 100 bps: the source-only peg alarms cannot be trusted until they agree (§3.7) |
| `FIXED_PEG_MARKET_UNREAD` | warning | The independent peg market has fewer than 5 trades in an hour or could not be read: only the source watches the peg |
| `QUEUED_CONFIG`, `QUEUED_SOURCE_ORACLE`, `QUEUED_GUARDIAN`, `PENDING_ADMIN` | warning | A governance change is pending: confirm it was intended, cancel it if not (§3.2, §3.4) |
| `REF_NOT_UPDATED` | warning | No `set_ref_price` for 7 days (§3.1) |
| `TTL_LOW`, `TTL_CRITICAL` | warning, alert | Call `extend_ttl` (anyone can) |
| `POOL_ORACLE_MISMATCH`, `RESERVE_NOT_CONFIGURED`, `DECIMALS_MISMATCH` | alert | The pool is not protected as assumed |
| `POOL_NOT_ACTIVE`, `BACKSTOP_BELOW_THRESHOLD`, `RWA_BORROWABLE` | warning | Pool state differs from the plan |
| `B_MAX`, `SUPPLY_NEAR_CAP`, `REF_NEVER_STEPPED` | info | The bound and how much of it is used |
| `SUDDEN_DROP`, `DROP_ON_THIN_VOLUME` | alert (warning on real volume) | One source record fell ≥ 5%; on thin volume, likely a push (§3.8) |
| `NEAR_CAP` | warning | The source has used over 80% of the cap's headroom: a small push reaches the cap (D15). A NAV rise: step `ref_price` up |
| `FIXED_PEG_DRIFT` | warning | A Fixed asset trades outside 0.995–1.005 (§3.7) |
| `SOURCE_GAPS` | warning | The source skipped records (a gap over 3 resolutions): an outage may follow (§3.6) |
| `NAV_DIVERGENCE` | warning ≥ 2 %, alert ≥ 5 % | The source left the independent NAV feed (`AEGIS_NAV_ORACLE`). Below: a downward push or an issuer event (§3.8); above: a pump (the cap bounds it) or a lagging NAV |
| `NAV_STALE`, `NAV_UNAVAILABLE` | warning | The NAV cross-check is off. With the D17 adapter the NAV is the adapter's own (`nav_price`), unless `AEGIS_NAV_ORACLE` names another feed |
| `PRICE_UNCONFIRMED` | alert | A fall is held at the NAV line (D17, §3.9) |
| `REF_NAV_GAP` | warning ≥ 2 %, alert ≥ 5 % | `ref_price` is away from the NAV. Above: the cap (and B_max) sits higher than the NAV supports, lower the ref; below: the cap may clamp honest prices, step it up (§3.1) |
| `NAV_CHECK_WITHOUT_FEED` | warning | An asset has a NAV check but the adapter has no NAV oracle: falls pass as in D16 |
| `QUEUED_NAV_ORACLE` | warning | A NAV oracle change or removal is queued (D17): confirm or cancel |
| `POOL_ADMIN_QUEUED` | alert | The pool's admin is queued to leave the pool guard (D16). Cancel it unless intended (`cancel_pool_admin`, admin or guardian) |
| `RESERVE_NO_LIMIT`, `RESERVE_OVER_LIMIT` | alert | A reserve has no guard limit, or exceeds it (D18, §3.10) |
| `RESERVE_LIMIT_QUEUED` | warning | A looser reserve limit is queued (D18): confirm or cancel (`cancel_reserve_limit`, admin or guardian) |
| `KEEPER_SILENT` | alert, warning | The keeper's heartbeat is old or missing (alert), or its last round needed attention (warning). The stored last good price is ageing (§3.11) |
| `SOURCE_STANDBY` | alert | The source has no usable price; the adapter answers from the last poked price and the NAV (D19, §3.6). Pause borrowing |
| `THIN_MARKET` | warning | Under $500 traded in the last 30 min or under 3 trades in the last hour: a push is cheap; if it lasts, re-run the risk engine (its supply cap follows volume) |

## D13: the ref updater (2026-12-05)

The reference price is split from the structural settings. `set_ref_price` is
signed by a separate `ref_updater` role (the admin until one is applied), takes
effect at once and needs no timelock, but each step moves the ref at most
`max_ref_step_bps` and steps are at least `min_ref_interval_secs` apart. Those
two limits, the ref updater itself, the source oracle, the guardian, the admin
and every other config field stay behind the 7-day queue and the multisig.

Risk: a stolen ref-updater key can walk the ref by at most
`(1 + step)^(86400 / interval) − 1` per day: 12.7 % per day at 50 bps / 1 h
(before D13: one 10 % step per day at most). The cap, band and window still
apply around the walked ref. Response: the admin or the guardian revokes the
ref updater at once (D16), the guardian puts the pool on ice, and the admin
queues a config that restores the ref if needed.

## D14: asymmetric price rule (2026-12-06)

- Upward, unchanged: prices above `ref × (1 + cap)` are clamped to it; above
  `ref × (1 + hard_band)` the adapter serves the last good price, else the cap
  (D15; before D15: `None`). `ref_price` rises only in steps of `max_ref_step_bps`, one per
  `min_ref_interval_secs`.
- Downward, never held back: a lower price passes at once and unchanged, with
  or without the window, so liquidations keep running in a real fall. Below
  `ref × (1 − low_band)` `lastprice` emits `price_below_band` and the monitor
  warns. The ref updater may lower `ref_price` at any time, as far as the live
source allows (D16).

Risk: a push down that lasts one source record now reaches Blend and can
liquidate borrowers with a thin margin (the simulator's `downward-push`: 15 of
50 positions at −25 %, before D14 none). The risk engine reports the cost of
such a push (`DOWNWARD_UNBOUNDED` for USTRY). Before D16 a stolen ref-updater
key could cut the ref to ~0 in one call, and the honest source then sat above
the new hard band: the answer fell to a cap near 0 and every borrower was
liquidatable (simulator `ref-cut-rwa`). D16 refuses a cut below the live source
and lets the admin or the guardian revoke the key at once.

## D15: never silent (2026-12-06)

The adapter has no pause, and above the hard band it answers the last good
price (window record or its stored `LastGood`, under 24 h old), else the cap;
never `None`. Blend traps on `None`, so either path used to stop liquidations.
New borrowing is stopped with the Blend pool's status instead, through the
pool guard (`contracts/pool-guard`), which is the pool's admin:

| Who | Can | Cannot |
| --- | --- | --- |
| Guardian (the adapter's, read live) | `pause_borrowing`: active pool → status 2 | lift it, lift an admin freeze, any other pool admin call |
| Guard admin (the multisig) | `admin_call(fn, args)`: every pool admin function; `pause_borrowing` | — |
| Anyone | `accept_pool_admin`, `extend_ttl` | — |

In status 2 Blend blocks borrowing only; liquidations, repayment, supply and
withdrawals continue (`docs/INTERFACES.md` §24.1). Since D16 only `poke(asset)`
stores the last good price (`lastprice` writes nothing), so a keeper is
required: without one a pump held past the window is answered with the cap.
`pnpm keeper` (`scripts/testnet/src/keeper.ts`) calls `poke(asset)` for every Guarded asset when a poke would store a newer record (fresh, not above the hard band; stored as at most the cap) and the stored price is at least 5 min old (`--refresh`); every 5 min (`--interval`), or one round with `--once` for a scheduler. `--dry-run` only prints the decisions; `--mock-feed` (testnet demo) also keeps the mock oracle's price fresh. The key (`KEEPER_SECRET`) only pays fees; it is created and funded on first run. Run it next to the
monitor (Task Scheduler, pm2, systemd); exit 1 with `--once` means the stored
price is missing or over 6 h old and could not be refreshed. Decision: `docs/decisions/D15.md`.

## D16: panel review (2026-12-06)

A fixed asset's ref changes only through the queue; a downward ref move may not
take the cap below the live source; the admin or the guardian can revoke the
ref updater at once; only `poke` stores prices (at most the cap); a stored
drop stands in only for the window; queued items expire 7 days after their ETA
and a queued config never restores an old ref (it applies with the live ref; a Fixed asset's is refused if its ref moved); the pool's admin moves
only through the pool guard's 7-day queue. Decision: `docs/decisions/D16.md`.

## D17: a NAV feed confirms a fall (2026-12-07)

A second, independent feed (the NAV oracle, RedStone on mainnet, a second mock
on testnet) may hold a fall that it does not confirm: below
`min(NAV, ref) × (1 − disagree_bps)` the adapter answers that line until ⅔ of
the last `confirm_secs` of source records are below it. The NAV never moves
the ref, the cap or the bands and never lowers an answer; anything wrong with
it gives D16. Who controls what:

| Change | How | Delay |
| --- | --- | --- |
| NAV oracle (or its removal) | `queue_nav_oracle` → `apply_nav_oracle`; cancel by admin or guardian | 7 days |
| An asset's NAV check and its parameters | `queue_asset_config` (fields `nav_asset`, `disagree_bps`, `confirm_secs`, `nav_max_age_secs`) | 7 days |
| Switch an asset's NAV check off | `nav_off(caller, asset)`, admin or guardian | Immediate (only restores D16) |

Decision: `docs/decisions/D17.md`.

## D18: reserve limits in the pool guard (2026-12-07)

| Change | How | Delay |
| --- | --- | --- |
| Tighten a reserve limit, or set one for an asset not yet in the pool | `set_reserve_limit` (admin) | Immediate |
| Loosen a reserve limit | `queue_reserve_limit` → `apply_reserve_limit`; cancel by admin or guardian | 7 days |
| Reserve change within its limit | `admin_call(queue_set_reserve)` → Blend `set_reserve`; cancel by admin or guardian (`cancel_queued_reserve`) | 7 days (Blend) |

Decision: `docs/decisions/D18.md`.

## D19: standby on a source outage (2026-12-07)

`fallback_secs` is part of the asset config (7-day queue). `nav_off` (admin or
guardian) ends the standby at once. Monitoring: `SOURCE_STANDBY`,
`PRICE_STANDBY` (event, hourly). Decision: `docs/decisions/D19.md`.
