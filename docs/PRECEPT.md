# AegisFi on Templar Precept

Read on 2026-12-07 from github.com/Templar-Protocol/precept at `6da63a5`
(2026-11-30), cloned read-only; nothing from it was built or run. Paths below
refer to that commit. Precept is Templar's fork of Blend v2: same pool,
reserve and auction code, with value-moving backstop paths switched off.
Its README says no official Precept market is live yet.

## Short answer

AegisFi works with Precept, but not "with no changes": a Precept pool
refuses any oracle whose `decimals()` is not 7, and the AegisFi adapter
answers in its source's decimals (14 for Reflector). Two ways to close the
gap:

1. **Now, no adapter change:** put Templar's own `sep40-rescale-adapter` in
   front of the AegisFi adapter (pool → rescaler → AegisFi → Reflector). It
   is immutable (no admin, no upgrade), forwards every read live and divides
   by 10^7. It is **unaudited** (its README says so). The pool guard accepts
   this chain since 2026-12-07 (see below).
2. **Later:** an output-decimals setting in the AegisFi adapter, so it
   answers at 7 decimals itself. That is a new adapter, hence a new pool;
   not done here.

## What is the same

| Point | Precept | Effect on AegisFi |
| --- | --- | --- |
| Oracle calls | `decimals()` and `lastprice(Asset::Stellar(reserve))` only (`pool/src/pool/pool.rs:100-143`) | The adapter's interface is the one Precept reads |
| Oracle address | Fixed at deploy; no `set_oracle`, no upgrade | Same as Blend: a new adapter means a new pool |
| Price age | Older than 86,400 s or `<= 0` → `InvalidPrice` | Same as Blend; D19's `fallback_secs < 86,400` holds |
| Status gate | Borrow blocked above status 1, liquidations never (`pool.rs:146-153`) | The pool guard's `pause_borrowing` (status 2) works unchanged |
| Admin on-ice | `set_status(2)` needs backstop q4w < 75 %; `set_status(0)` the threshold and q4w < 50 % (`pool/src/pool/status.rs:84-141`) | Same as Blend |
| `get_config`, `get_reserve`, `queue_set_reserve`, `cancel_set_reserve`, `propose_admin` | Same signatures (`pool/src/contract.rs`) | Pool guard, status and scan read them as for Blend |
| Liquidations | Blend's Dutch auctions, filled by outside bots | Same as Blend |

## What differs

| Point | Precept | Effect on AegisFi |
| --- | --- | --- |
| Oracle decimals | Must be exactly 7: checked when the pool leaves setup and on every price load (`status.rs:95-101`, `pool.rs:108-110`) | AegisFi adapter (14) is refused directly; use the rescaler or a 7-decimal adapter |
| No price | Clean `InvalidPrice` error instead of Blend's `unwrap_optimized` trap | Same outcome for users (the transaction fails); clearer error |
| Future timestamp | Refused (`pool.rs:135`) | The adapter returns source timestamps; none in the future |
| Reserve changes after activation | Only `enabled: true → false`; no new reserves, no other field changes (`docs/changes-from-blend-v2.md`, "Reserve configuration after activation") | Stronger than D18: `c_factor` and `supply_cap` are fixed for the pool's life, so B_max cannot be raised by the admin at all. D18's limits still apply to queued changes but are redundant there |
| Admin freeze (status 4) | One way: nothing leaves 4, not even the admin | The pool guard never sets 4; the multisig must not either unless the pool is to close |
| `update_pool`, emissions, backstop rewards, interest and bad-debt auctions | Switched off (trap with `BadRequest`) | `admin_call("update_pool")` fails; nothing else in AegisFi uses them |
| Losses | Bad debt socialised to that reserve's lenders at once; the backstop pays nothing | The risk engine's jump-risk limit (B_max ≤ backstop × multiple) does not apply: with a backstop of 0 it gives a supply cap of 0 for a token whose issuer can freeze or claw back. A Precept mode would size the cap by what the USDC lenders accept to lose. Not done here |

## Pool guard change (2026-12-07)

The guard's constructor refused any pool whose oracle was not the adapter
itself (`WrongOracle`). It now also accepts an oracle that is a rescaler of
the adapter, checked by reading it:

- `config()` has `source` = the AegisFi adapter;
- `config().aliases` is empty (an alias can make the rescaler ask the adapter
  for another asset, e.g. answer the RWA with the fixed USDC price);
- `decimals()` = 7.

Test: `precept_a_pool_behind_an_unaliased_7_decimal_rescaler_of_the_adapter_is_accepted`
(`contracts/pool-guard/src/test.rs`), with a stand-in for the rescaler's two
read functions. A real Precept pool was not deployed.

## Not verified

- An end-to-end run against a deployed Precept pool on testnet (Templar's
  release notes mention a testnet rehearsal pool; its address was not read).
- The rescaler's truncation: it rounds every price down by up to 1e-7 USD,
  collateral and debt alike; at AegisFi's cap the effect on B_max is below
  one unit of the 7th decimal per token.
- Templar's `pool-oracle-adapter` and `oracle-tripper` (their proxy-oracle
  runtime and incident response) were not reviewed.

Sources: github.com/Templar-Protocol/precept (README, `docs/changes-from-blend-v2.md`,
`pool/src/pool/pool.rs`, `pool/src/pool/status.rs`, `sep40-rescale-adapter/`).
