# AegisFi threat model and audit preparation

Scope, trust assumptions, attacks with their mitigations and what is left, and
a checklist for an external audit. Facts about Blend, Reflector and Stellar
are sourced in `docs/INTERFACES.md`; roles and procedures in `GOVERNANCE.md`.

## 1. Scope

| In scope | Path | Notes |
| --- | --- | --- |
| AegisFi oracle adapter | `contracts/aegis-adapter` | The only contract a production pool would depend on |
| Mock oracle | `contracts/mock-oracle` | Testnet stand-in for Reflector Pulse; not for production |
| Analyzer, risk engine | `packages/analyzer`, `packages/risk-engine` | Off-chain; produce *recommendations* a human approves |
| Simulator | `packages/simulator` | TS copy of the adapter, pinned by parity vectors |
| Web app | `apps/web` | Local demo; listens on 127.0.0.1 only |
| Testnet scripts | `scripts/testnet` | Deploy, setup, keeper, monitor, status; testnet only. Reads are retried, writes never are; `--dry-run` on deploy, setup and keeper |
| Pool guard | `contracts/pool-guard` | The pool's admin contract (D15, D16, D18); in scope with the adapter |
| CI | `.github/workflows` | Actions pinned by commit hash; no secrets; advisories and secret scan (section 6) |

Out of scope (this version): Blend v2 itself (unmodified, commit `0bf9b74`),
Reflector, the Stellar network, TWAP, multi-source pricing, mainnet
deployment.

## 2. The claim

For a pool whose oracle is the adapter, with the RWA reserve at
`l_factor = 0` and USDC in `Fixed` mode (D2):

> However far the source price is pushed **up**, the USDC borrowable against
> the RWA is at most `B_max = supply_cap × p_cap × c_factor`, with
> `p_cap = ref_price × (1 + cap_bps / 10⁴)`.

The claim is about the upside. A push **down** is not bounded (A3, D12), and
the claim holds only under the assumptions below.

It rests on: (a) the adapter never returns a price above `p_cap`; (b) USDC is
always priced at `ref_price` = 1, which only the 7-day queue can change (D16,
`FixedRefLocked`); (c) Blend's borrow limit is linear in the
collateral price (`docs/INTERFACES.md` §5); (d) `supply_cap` bounds the
collateral (§6); (e) the pool admin does not raise `c_factor` / `supply_cap`
above the pool guard's reserve limits (D18: refused in code; a looser limit
needs its own 7-day queue that the guardian can cancel) and the adapter admin does not raise `ref_price` / `cap_bps` (each behind a
7-day lock, `GOVERNANCE.md` §2); the ref updater raises `ref_price` only by
`max_ref_step_bps` per interval; (f) USDC holds its peg (a de-peg is alerted,
not priced).

## 3. Trust assumptions

1. The adapter admin multisig is honest (M of N). It sets `ref_price`.
2. The pool admin is honest, or lenders watch the 7-day reserve queue.
3. The source oracle (Reflector Pulse) is live; it may be *manipulated* (that
   is the threat), but it is not assumed to be *malicious code*. A reverting or
   garbage-returning source yields `None` (`try_lastprice`, D7).
4. The issuer may freeze or claw back at any time (modelled as jump risk).
5. Stellar consensus and the Soroban host behave as specified.
6. The NAV oracle (D17; RedStone on mainnet) is **not** trusted: its owner can
   upgrade or remap it at once (docs/INTERFACES.md §27.2). The adapter only
   lets it raise an answer during an unconfirmed fall, to at most
   `ref × (1 − disagree)`, for at most about `confirm_secs`.

## 4. Attacks and mitigations

| # | Attack | Mitigation | Residual risk |
| --- | --- | --- | --- |
| A1 | Pump the source price (YieldBlox) | Cap clamps to `p_cap`; above the hard band the adapter answers the last good price (window record or stored, D11, D15), else the cap | Borrowing up to `B_max` at `p_cap` if the attacker also holds the cap; c_factor is sized so pushing to the cap does not pay (`docs/INTERFACES.md` §16) |
| A2 | Pump above the band to **block** liquidations (breaker griefing, D1's weakness) | D15: above the band the adapter never returns `None`. It answers the newest good record of the window, or the stored last good price (written only by `poke`, at most the cap, up to 24 h, D16), else the cap | Without a keeper the stored price ages, and a pump held past the window is answered with the cap: a borrower whose fair price is far below the cap is not liquidatable until the source returns (simulator `hold-above-band`). A source held **just under** the hard band is answered with the cap with no fallback at all (simulator `hold-in-band`; monitor `CAPPED_STREAK` after 15 min) |
| A2b | Push one record down, then pin it with a pump (dip pin) | D16: a stored or window record below the low band stands in only for `window_secs`, then the answer is raised to `ref × (1 − low_band)` | The dip itself passes once (A3); simulator `dip-then-pin`; monitor `DIP_PINNED` |
| A3 | Push the price **down** to trigger liquidations | D17 (asset with a NAV check): below `min(NAV, ref) × (1 − disagree)` the adapter answers that line until ⅔ of the last `confirm_secs` of records are below it (`price_unconfirmed`, monitor `PRICE_UNCONFIRMED`). Without a NAV check: none since D14, drops pass at once | With D17 the attacker must hold the push for ⅔ of `confirm_secs` (8 records, ≈ 35 min at 300 s; simulator `push-down-nav`), and a push smaller than `disagree` still passes. Without D17 one record gets through (simulator `downward-push`; risk engine `DOWNWARD_UNBOUNDED`, D12) |
| A3b | Corrupt the NAV feed (owner upgrade, remap, stale, cut) | The NAV only raises an answer during an unconfirmed fall, to at most `ref × (1 − disagree)` < cap; a missing, stale, zero or failing NAV gives D16; guardian `nav_off` is instant; the NAV oracle changes only through the 7-day queue | A pumped NAV delays a real fall like a lagging one, by ≈ ⅔ of `confirm_secs` (simulator `nav-feed-fail`); B_max is unchanged |
| A4 | Stale price or source outage | `max_age_secs` (< 86,400); Blend's own 24 h check also applies. D19: with a NAV check and `fallback_secs`, the adapter answers from the last poked price bounded below by a fresh NAV, for at most `fallback_secs` | Without D19, `None` halts the pool for the asset until the source updates. With it, a fall during the outage is not seen (the answer stays at the stored price, never above it or the cap), so new borrowing at a stale price is possible until the guardian pauses it (simulator `source-outage`, `staleBorrowEdgeUsdPerToken`) |
| A5 | Manipulate USDC's price | `Fixed` mode: the source is never read for USDC | A real USDC de-peg is not reflected (accepted, D2); the monitor raises `FIXED_PEG_BREAK` when the source's USDC price leaves $0.99–$1.01, and, with `AEGIS_MONITOR_PEG_MARKETS`, `FIXED_PEG_MARKET_BREAK` from an independent Horizon market (`docs/INTERFACES.md` §34); the guardian can stop new borrowing |
| A6 | Admin or ref-updater key abuse | Multisig; 7-day queue for configs, sources, guardian, ref updater (queued items expire 7 days after the ETA, a stale queued config is refused); upward `ref_price` steps ≤ `max_ref_step_bps` per `min_ref_interval_secs`; downward only as far as the live source (D16); a Fixed ref only through the queue; guardian can cancel queued changes and revoke the ref updater | M colluding signers can move ref up step by step, down to the source, and act on the pool through the pool guard (reserve changes behind Blend's 7-day lock); they cannot upgrade the contract. Before D16: one call cut USDC or the RWA ref to ~0 (simulator `ref-cut-usdc`, `ref-cut-rwa`) |
| A7 | Guardian key abuse | Can only put an active pool on ice (pool guard), cancel queued config, source, ref-updater and pool-admin changes, and revoke the ref updater; cannot cancel its own replacement (`cancel_guardian` is admin only) or touch the admin handover; the adapter has no pause | Repeated on-ice calls stop new borrowing (not liquidations, repay or withdrawals) until the 7-day replacement applies |
| A8 | Pool admin raises `c_factor` / `supply_cap`, or moves the pool's admin | D18: the pool guard refuses a reserve change above its limit; loosening a limit is its own 7-day queue, vetoable by the guardian, followed by Blend's 7-day reserve queue; the pool guard's 7-day `queue_pool_admin` (D16) | Lenders must watch the queue. Every pool admin call goes through the guard's `admin_call`, whose event carries the arguments: `pnpm monitor` alerts `POOL_RESERVE_CHANGE` when a change is queued and `RESERVE_CHANGED` when it applies |
| A9 | Issuer freezes or claws back the pool's RWA | Risk engine: `supply_cap` sized so the backstop covers a permanent freeze of B_max (jump-risk cap) | The backstop's value moves with BLND (simulator `backstop-stress`: −50 % BLND → 57.7 % coverage) |
| A10 | Thin market: collateral cannot be sold in a liquidation | `h_liq` haircut from SDEX + AMM depth (Soroswap and Aquarius constant-product pools included); `supply_cap` bounded by depth and by 90 days of traded volume (risk config 1.6.0, `THIN_MARKET`, `NO_TRADED_MARKET`); monitor `THIN_MARKET` | Depth can vanish (simulator `liquidity-cut`, `cascade`) |
| A11 | Impersonating token (same code, other issuer) | Analyzer: `sameCodeOtherIssuers`, SEP-1 `CURRENCIES` check | Off-chain; a human must read the card |
| A12 | Issuer controlled by a single key | Analyzer reports `issuer.control.keysFor*` (stellar-core thresholds: LOW for AllowTrust/SetTrustLineFlags, MEDIUM for Clawback/Payment, HIGH for signer changes) | Informational |
| A13 | Unconfigured reserve in a pool using the adapter | `lastprice` → `None` (D3); risk engine refuses such pools | — |
| A14 | Integer overflow in band math | Checked i128 arithmetic; a band limit that overflows → `None` (fail closed); `overflow-checks = true` in release | — |
| A15 | Storage expiry (TTL) | Reads extend the instance TTL; `extend_ttl` (anyone) extends every asset's entries | If nobody reads or calls for > 30 days, entries need restoring |
| A16 | Web app: DNS rebinding / CSRF / open relay | Host allowlist on every route (421), same-origin JSON only, relay and dev signer accept only transactions this server prepared, local-only services | Local demo only; not a hosted service |
| A17 | SSRF through the issuer's `home_domain` (SEP-1 fetch) | Public DNS names only (no IPs, ports, `localhost`, private suffixes), the name must resolve only to public addresses, `https`, no redirects, 100 KB streamed limit, timeout, generic errors | DNS rebinding between the check and the fetch; the web app runs locally |
| A18 | A token naming itself after another (`name()` = `USDC:G…`) in a pool scan | The name is kept only if the address is that asset's SAC on the network (`verifiedSacName`) | — |
| A19 | Footprint failure: a price-dependent write in `lastprice` | `lastprice` writes nothing but TTL; only `poke` stores (D16, tests `lastprice_writes_no_storage`, `d17_a_hold_writes_no_storage`) | The NAV read (D17) and the window's history read happen only on some prices, like any source read whose keys change with each record: a transaction simulated before a new record may need re-simulating |
| A20 | Dependency or CI supply chain (npm, crates, GitHub Actions, the stellar-cli download) | `pnpm install --frozen-lockfile`; Actions pinned by commit hash; stellar-cli checked against a pinned SHA-256; CI has read-only permissions and no secrets; `pnpm audit --prod` (high), `cargo deny check advisories bans sources` and a gitleaks scan on every push; Dependabot proposes weekly updates (`.github/dependabot.yml`) | No licence check yet; duplicate versions only warn; a compromised pinned action hash is not detected until it is rotated |
| A21 | A testnet script spends or deploys by accident, or loses a key | Scripts refuse any network but testnet; keys are written to `.env` (git-ignored) before anything is sent and are never printed; a re-run resumes from saved state (`setup-pool`) or reuses contracts with the same wasm (`deploy-oracles`); replacing the adapter needs `--force`; `--dry-run` prints the plan without a key, a file write or a transaction | `.env` is plain text on the operator's machine; testnet keys only |
| A22 | A taken-over admin key leaves a queued change (source, guardian, NAV oracle, ref updater, config) and then hands the admin role away | `accept_admin` drops every queue (D17 hardening, test `an_admin_transfer_drops_what_the_old_admin_queued`); the guardian can still cancel anything queued before | Between the takeover and the transfer the 7-day queue and the guardian are the only brakes; a guardian key that is itself compromised or absent cannot cancel |
| A23 | The NAV oracle is removed (or made the source) so D17 and D19 go quiet | `apply_nav_oracle(None)` is refused while an asset has a NAV check; the NAV oracle may not be the source oracle (`InvalidNavOracle`) | An asset's NAV check can still be switched off on purpose (`nav_off`, a queued config) |
| A24 | A ref updater key (stolen, or a bot on one bad record) cuts the ref at a brief source dip so the recovering source is clipped and borrowers are liquidated wrongly | A free cut must cover the source's whole recent window (D13 hardening, `ref_covers_records`); otherwise one step per interval; the admin or the guardian can revoke the role at once | A fall that lasts the whole window is followed at once, so a source held low for an hour still moves the ref; the ref updater's upward steps are bounded as before |
| A25 | A queued source oracle that does not price a guarded asset is applied, freezing the reserve (`None`, D3) | `apply_source_oracle` refuses it (`SourceDoesNotPriceAsset`) | A source that prices the asset but wrongly is the admin's 7-day-queued choice, with the guardian's veto |
| A26 | The guard's admin multisig, with a threshold of its keys stolen, hands the guard (and with it the pool) to the thief at once | The handover is visible (`GUARD_PENDING_ADMIN` alert, `AdminProposed` event) and the guard drops what the old admin queued; the guard's limits (D18) still bound what the new admin can ask of the pool, and its loosening is queued 7 days with the guardian's cancel | No delay and no guardian veto on the handover itself, by D16 (a guardian veto would let a rogue guardian lock the admin out); the multisig threshold and signer separation are the defence |
| A27 | A new NAV oracle that does not know a NAV-checked asset is applied, so `read_nav` answers `None` and D17 and D19 fail open without a word | `apply_nav_oracle` needs a positive record, rescalable to the adapter's decimals, for every NAV-checked asset (`InvalidNavOracle`); deployed on testnet 2026-12-15 | A feed that prices the asset wrongly is the admin's 7-day-queued choice, with the guardian's veto |
| A28 | A pool admin move already proposed to the pool (after the queue) cannot be withdrawn: Blend proposals never expire and have no cancel | `cancel_pool_admin_proposal` (admin or guardian) proposes the guard itself again, which replaces the pending address (checked against the real pool wasm); deployed on testnet 2026-12-15 | Once the new admin has accepted, nothing can undo it |
| A29 | Two queued changes of one kind overwrite each other, so a guardian cancel can be undone silently by a requeue, or an old queue can be swapped under review | A queue of the same kind must be cancelled or expire first (`AlreadyQueued`); the ref updater can never be the guardian | A key that is both admin and ref updater is still a single point of failure |
| A30 | A listed asset cannot be removed, so a retired token keeps a live config forever | `queue_remove_asset` goes through the same 7-day queue with `cancel_remove_asset`; the NAV check says when it cannot confirm a fall (`NavCheckSkipped` event) | Removal is irreversible once applied; re-adding is a new queue |

## 5. Invariants for an auditor

Adapter (`contracts/aegis-adapter/src/lib.rs`):

1. `lastprice` of a `Guarded` asset is either `None` or a price `p` with
   `0 < p ≤ p_cap` and the timestamp of a source record (never invented).
2. `lastprice` of a `Fixed` asset is `ref_price` at the ledger time.
3. `lastprice` needs no auth and writes no storage except TTL extension (D16).
   It emits `price_above_band` / `price_below_band` / `price_capped`
   (D14, D15, D16). Only `poke` writes `LastGood`: a fresher, fresh source
   record not above the hard band, stored as `min(price, p_cap)`.
4. An unconfigured asset returns `None` from `lastprice`, `price`, `prices`.
   A configured `Guarded` asset with a fresh positive source price never
   returns `None` (no pause, D15). An answer below `ref × (1 − low_band)` that
   is not the latest source record is at most `window_secs` old (D16).
5. A configured asset's config changes only through the 7-day queue (expiring
   7 days after the ETA; applied with the live ref, so it never restores an old one) or
   `set_ref_price`: upward at most `max_ref_step_bps` per
   `min_ref_interval_secs`; downward only while `new_ref × (10⁴ + cap) ≥
   p_src × 10⁴` for a fresh source price (else one step per interval); never
   for a `Fixed` asset (D13, D14, D16).
6. Only the admin can queue or set; the guardian can only cancel queued
   config, source and ref-updater changes and revoke the ref updater;
   `cancel_guardian` is admin-only. In the pool guard the guardian can only
   move an active pool to status 2 and cancel a queued pool-admin move;
   `admin_call` refuses `propose_admin`.
7. `validate`: `cap_bps ≤ hard_band_bps`, `low_band_bps ≤ 10⁴`,
   `window_secs < 86,400`, `0 < max_age_secs < 86,400`,
   `max_ref_step_bps ≤ 1,000`, `ref_price > 0`, and `Fixed` has every band 0.
   With a NAV check (D17): `Guarded`, `0 < disagree_bps < 10⁴`,
   `0 < nav_max_age_secs < 86,400`, `0 < confirm_secs ≤ 11 × source
   resolution`, and a NAV oracle set; without one, all three are 0.
8. The NAV check (D17) never lowers an answer, and an answer it changes is at
   most `ref × (1 − disagree)` with the answer's own timestamp. A missing,
   stale, non-positive or failing NAV, or source history that does not reach
   back `confirm_secs`, gives exactly the D16 answer. `nav_off` (admin or
   guardian) only removes the check; the NAV oracle changes only through the
   7-day queue and must have ≤ 18 decimals and a base of `Other(USD)` or the
   source's base. Seeded random test:
   `d17_never_lowers_an_answer_and_never_exceeds_ref_less_disagree_when_holding`.

The contract tests check these, including a seeded random test
(`no_windowed_price_can_exceed_the_cap`: random histories and latest prices
through the contract never answer above the cap or older than the window), and
`adapter_vectors_match_the_fixture` pins the TS simulator to the contract.

## 6. How to reproduce

```
stellar contract build            # first: the tests load the mock oracle's wasm
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace            # 129 adapter, 30 pool guard, 16 mock oracle (2026-12-14)
corepack pnpm install --frozen-lockfile
corepack pnpm -r run build
corepack pnpm -r run typecheck
corepack pnpm -r run test
corepack pnpm lint
corepack pnpm docs:check          # README addresses and INTERFACES index match their sources
corepack pnpm audit --prod --audit-level=high
cargo deny check advisories       # deny.toml
```

CI runs the same, split into jobs (`.github/workflows/ci.yml`): `contracts`,
`quality` (lint, docs drift), `typescript` and `security`. The wasm hashes in
`artifacts/deployment.json` are of the build deployed on testnet; the
`contracts` job builds on Linux and fails if those hashes differ from
`artifacts/wasm-hashes.json` (`docs/operations/REPRODUCIBLE-BUILD.md`).

## 7. Known limitations

- One source oracle; no TWAP (out of scope). The window is a confirmation
  delay, not an average.
- `ref_price` is only as good as the NAV the admin enters.
- The risk engine's haircuts are models (a 95 % upper bound on σ and a
  Student-t fitted to 7 days of hourly returns, a static order book and current
  AMM reserves); the simulator shows their sensitivity but does not prove them.
  Aquarius stable and concentrated pools are not modelled.
- The jump-risk cap assumes the backstop's value at analysis time.
- The bound is upward only. Without a NAV check one record pushed down passes
  at once and can liquidate every borrower whose margin is smaller than the
  push (D12, D14). With one (D17) a push must be held for ⅔ of `confirm_secs`,
  a push smaller than `disagree_bps` still passes, and a real fall the NAV has
  not caught up with is delayed by about that long.
- D17's `disagree_bps` and `confirm_secs` are starting values; they need two
  weeks or more of `pnpm nav-watch` data before use beyond testnet.
- A keeper (`pnpm keeper`) is required since D16: without `poke` the stored
  price ages and a held pump is answered with the cap. `poke` is permissionless
  (no `require_auth`), so the keeper is not a single point of failure: any
  number of operators can run one, a stolen keeper key can only pay fees, and
  a backup runs from GitHub Actions (`.github/workflows/backup-keeper.yml`,
  `docs/operations/RUNBOOK.md` §1). Nothing pays a keeper to run: liveness
  still depends on at least one operator choosing to. GitHub's cron ran the
  5-minute feeder only every few hours on 2026-12-20, so the Actions backup
  alone cannot hold the stored price fresh (RUNBOOK §1).
- The testnet mock oracle has no keeper of its own: its admin key writes every
  price (`pnpm keeper --mock-feed` rewrites them), so it proves nothing about a
  real source's freshness or depth.
- D18 (pool guard limits) and D19 (standby) are tested and, since 2026-12-12,
  deployed on a new testnet pool (`docs/INTERFACES.md` §30.1). The earlier
  D15–D17 pools remain on chain; their guards have no limits.
- On Templar Precept the adapter needs Templar's unaudited rescaler in front
  (`docs/architecture/PRECEPT.md`), and Precept has no backstop: the jump-risk cap does not
  apply there.
- The D15, D16 and D17 testnet adapters and pools stay on chain with their old
  behaviour; the current pool (2026-12-12, `artifacts/deployment.json`) uses the
  D19 adapter and the D18 pool guard.
- The `lastprice` footprint depends on the source's history: a transaction
  simulated just before a new source record may need re-simulating (A19).
- The adapter was not externally audited. Neither was Blend's
  `oracle-aggregator`, which it resembles.
