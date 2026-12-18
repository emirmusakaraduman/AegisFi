# AegisFi pilot: draft

A draft for discussing a testnet pilot with a Blend pool curator and an RWA
issuer. Numbers come from the committed USTRY example
(`packages/risk-engine/examples/ustry-mainnet-report.json`,
`packages/simulator/examples/simulation-report.json`); everything else is a
proposal, not a commitment.

## 1. Problem

On 22 February 2026 the YieldBlox pool lost about $10–11 M: 13,003 USTRY
(≈ $1.05 each) borrowed 1,000,196.70 USDC against a manipulated Reflector
price. Blend's code worked as written; the pool's configuration let one price
read decide everything. Any pool that accepts a thinly traded RWA as
collateral has the same exposure.

## 2. What AegisFi offers

1. **A risk card** per token: issuer powers and who can use them, SAC admin,
   SEP-1 attestation, holders, SDEX and AMM depth, the oracle and its kind.
2. **Recommended Blend parameters** with a reason for each, and red lines that
   say "this token cannot be collateral" instead of guessing.
3. **The AegisFi oracle adapter** between Blend and Reflector: a cap, a
   last-good-price fallback above the band that never goes silent, a staleness
   limit, a fixed USDC price, timelocked governance, and a pool guard that
   stops new borrowing without stopping liquidations.
4. **A stress test** of the parameters: 23 scenarios (the list in `packages/simulator/src/scenario-list.ts`), YieldBlox replayed.

For the USTRY example (NAV 1.08, backstop $62,500): c_factor 0.83, supply cap
68,000 USTRY, B_max ≈ $62,174, against ≈ $1,000,000 without the adapter.

## 3. Pilot plan (testnet)

| Week | Step | Owner |
| --- | --- | --- |
| 1 | Pick the token; run the analyzer on its mainnet data; review the card together | AegisFi + issuer |
| 1 | Agree on the NAV source, update cadence and the adapter admin signers | Issuer + curator |
| 2 | Run the risk engine and the simulator; agree on the parameters | Curator |
| 2 | Deploy adapter, pool and backstop on testnet with the agreed parameters | AegisFi |
| 3 | Exercise the governance procedures: a NAV step, a queued change, a guardian on-ice call through the pool guard, an admin rotation | All signers |
| 3–4 | Attack drills on testnet: pump, breaker griefing, downward push, stale source | AegisFi |
| 4 | Report: what held, what did not, what a mainnet launch would need | AegisFi |

Operations tooling for weeks 2-4 (testnet, all in `scripts/testnet`): `pnpm status`
(one read, exit 0/1/2), `pnpm monitor` (continuous, webhook), `pnpm keeper`
(stored price; `--mock-feed` while the source is a mock). Deploy, multisig and
pool setup accept `--dry-run` to show the plan without sending anything, and
they resume after a failure. A 15-minute walkthrough of the whole path is in
[`DEMO.md`](DEMO.md).

## 4. What we need from partners

- **Issuer:** a NAV feed (or published NAV history), the token's issuer and
  SAC admin policy, whether the pool will be authorized, a liquidator plan.
- **Curator:** the intended pool size and backstop, the signer set for the
  pool admin, review time for the parameters.

## 5. Success criteria

- Every recommended parameter accepted or changed with a written reason.
- All four governance procedures executed on testnet by the real signers.
- Every attack drill ends within its simulated bound.
- An external audit scope agreed for the adapter (`docs/security/THREAT-MODEL.md`).

## 6. Liquidators and the issuer

A Blend liquidation hands the liquidator the collateral as a **pool position**
(bTokens), not as tokens (`docs/INTERFACES.md` §5, §11.3). The token only moves
when the liquidator withdraws it, and that is where the issuer's powers apply:

| Issuer setting | What a liquidator needs | What the issuer must commit to |
| --- | --- | --- |
| `AUTH_REQUIRED` | An authorized trustline (or SAC `set_authorized` for a contract liquidator) before withdrawing seized collateral; without it the position stays in the pool and the liquidator carries price risk | An onboarding path for liquidators (KYC if needed) with a response time agreed in writing; at least one standing liquidator (the issuer itself, a market maker) authorized before launch |
| `AUTH_REVOCABLE` | Nothing up front | Not to deauthorize the pool contract: that blocks every transfer into and out of the pool, including the final withdrawal of seized collateral; if a legal order forces it, notice to the curator and the guardian first |
| `AUTH_CLAWBACK_ENABLED` | Nothing up front | The events in which it would claw back from the pool, in writing; the backstop is sized to cover a permanent freeze of B_max (`--backstop-usd`, risk engine §20.3), which is the only cover for the lenders |

The analyzer's red line `PERMISSIONED_WITHOUT_LIQUIDATOR_AUTH` blocks an
`AUTH_REQUIRED` token until `--liquidator-auth-planned true` is declared; the
pilot turns that declaration into the written commitment above. USTRY is not
`AUTH_REQUIRED` but is revocable and clawback-enabled, so the last two rows
apply to it. Whether an issuer accepts these terms is the first question of the
pilot, not an assumption of it.

## 7. Revenue options (not decided)

Weighed, with a recommended order, in [`REVENUE.md`](REVENUE.md).

Listed so partners can react; none is assumed, and each has a conflict to manage.

| Option | Who pays | Conflict and mitigation |
| --- | --- | --- |
| Grant-funded open source (e.g. a Stellar Community Fund round) | Ecosystem fund | None with partners; does not pay for operations (guardian, keepers) |
| Per-pool risk review and parameter curation | Pool curator | The curator wants a large `supply_cap`; publish the risk card, report and simulation for every pool |
| Listing analysis for an issuer | Issuer | The issuer wants a "recommended" verdict; the red lines and the report are reproducible from public data and the published config |
| Backstop deposit in the pool | AegisFi's own capital earns the pool's `bstop_rate` share | Aligned with lenders (the backstop is first loss), but ties the analyst to the pools it rates; disclose it |
| Operated guardian and status checks for a pool | Curator | A paid operator may hesitate to stop borrowing; the rule is written in `GOVERNANCE.md` §3.3 |

## 8. Before any mainnet use

- External audit of the adapter.
- Run the monitor (`pnpm monitor`, `GOVERNANCE.md` §4) for the mainnet
  adapter and pool, with a webhook to the guardian and the curator, under a
  process manager, and watch that it stays alive. It reads testnet only today;
  mainnet needs the network switch and an RPC that keeps events long enough.
- A decision on TWAP or a second source (out of scope here).
- Legal review of the issuer's freeze and clawback terms (section 6).

## 9. Open questions

- Who operates the guardian key, and with what response time?
- Who pays for keeper calls (`extend_ttl`, `apply_*`, and on testnet the mock
  oracle's price: with `max_age_secs` 900 the adapter returns `None` 15 minutes
  after the last write)?
- Which revenue option, if any (section 7).
