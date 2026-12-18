# AegisFi pitch

Every number below comes from the README and the tests, and can be reproduced:
`pnpm proof` re-runs the tests behind each claim, `pnpm simulate` re-runs the
scenarios. Nothing here has been sent to anyone.

## One line

AegisFi is an open-source safety layer that lets tokenized real-world assets be
used as collateral in Blend v2 pools on Stellar without a manipulated price
feed being able to drain the pool.

## The problem

On 22 February 2026 an attacker supplied 13,003 USTRY (about $1.05 each),
pushed the Reflector price up, and borrowed 1,000,196.70 USDC against it.
Losses were about $10–11 million. Blend's code had no bug: the pool's oracle
configuration did. The result is that pools shy away from RWA collateral, so
Stellar's tokenized-asset supply sits largely unused in lending.

## The result on the YieldBlox attack

| | Without AegisFi | With AegisFi |
| --- | --- | --- |
| USDC an attacker can borrow | 1,000,196.70 | 11,140.97 |
| Assumes | | the USDC peg holds, the keeper keeps the reference price fresh, the admin multisig does not loosen the limits |

Simulated with the adapter's exact logic on the attack's own numbers, under the
assumptions above (`pnpm simulate`; the test is listed on the `/proof` page).

## What AegisFi does

1. **Analyze** the token and its issuer: freeze and clawback powers, SAC
   admin, markets, depth, volatility.
2. **Recommend** pool parameters (`c_factor`, `supply_cap`, `l_factor`, ...)
   with a stated manipulation cost, and refuse tokens that must not be
   collateral.
3. **Stress-test** them in 23 scenarios, each with and without the adapter,
   using the contract's exact logic.
4. **Protect on chain** with two Soroban contracts that plug into the two
   places Blend already exposes, so Blend itself stays unmodified:
   - **`aegis-adapter`**, the pool's oracle. It reads any SEP-40 source,
     checks it, and clips the price at a cap. It has no pause switch and no
     upgrade function.
   - **`pool-guard`**, the pool's admin. A guardian can stop new borrowing at
     once. Reserve changes sit behind a 7-day timelock and per-reserve limits,
     and the admin is a multisig.

The claim, tested: however far the feed is pushed up, the debt drawn against
the token is bounded by `supply_cap × price cap × c_factor` (exactly, times the
debt reserve's `l_factor` over the debt price; see `docs/operations/MAINNET.md`). The bound
assumes the debt asset (USDC) holds its peg, the keeper keeps the reference price
fresh, and the admin multisig does not loosen the limits (any loosening waits
7 days in public).

## Why not just use a NAV feed?

A second price feed does not remove the problem; it adds a second thing to
trust. AegisFi uses a NAV feed only to **confirm a fall**: a drop the NAV feed
does not support is held at a safe line for a bounded time instead of
liquidating borrowers on one thin-market push (D17). A broken, stale, missing
or malicious NAV feed cannot make the adapter worse than without it. The
feed never sets the price, the reference or the cap.

## What exists today

Try it without a wallet: the workbench replays the YieldBlox attack (`/workbench?demo=1`), and `/proof` lists the test behind every claim.

- Contracts, analyzer, risk engine, simulator, web workbench (Freighter),
  keeper and monitor, all on Stellar **testnet**.
- Claims are tied to tests: the site's `/proof` page lists the test behind each
  one.
- A read-only A–F grade for existing mainnet Blend v2 pools (`pnpm scan-pool`).
- MIT licensed. Unaudited, testnet only.

## What we are asking for

The latest contracts (D18, D19) are already on testnet and the CI-backed proof
page is live, so the 30-day sprint (Instaward) is for what is still open:
collect two weeks of read-only mainnet NAV data to calibrate D17, and run a
testnet pilot with one real issuer or pool curator. After that: freeze the
contracts and apply for the Soroban Audit Bank and an SCF Build Award.

## Known limits (say them first)

- A Blend pool's oracle cannot be changed, so AegisFi protects **new** pools,
  not existing ones.
- It bounds the upward push and slows an unconfirmed fall. It cannot make a
  thin market deep.
- The adapter's admin multisig is the root of trust. On testnet one operator
  holds the keys.
- No audit yet, and no revenue model decided (a recommendation is in `docs/project/REVENUE.md`).
