# How the pool grade is computed

The pool scanner (`pnpm scan-pool`, and the **Scan an existing Blend pool** tab on the site) gives an
existing Blend v2 pool a grade from **A** to **F**. This page explains where that letter comes from.
The code is `packages/risk-engine/src/pool-scan.ts`; the thresholds are in the `poolScan` section of
`packages/risk-engine/config/risk-config.json` (config 1.6.0).

> **Automated estimate from on-chain data. Not investment advice.** The grade is computed from a
> single snapshot of the pool, its oracle and, where available, the collateral's Stellar markets.
> It can be wrong, and it says nothing about the issuer, the legal claim behind a token or the future.

## 1. No weights: the grade is the worst finding

The scanner does not add up a weighted score. It produces a list of **findings**. Each finding has
one of four severities, and the grade is set by the most severe finding:

| Grade | Rule | Meaning |
| --- | --- | --- |
| **F** | at least one `critical` finding | the pool can be drained for profit now, or a price it needs is missing or stale |
| **D** | at least one `high` finding, no critical | a cheap or unmeasured attack, or an empty backstop |
| **C** | at least one `warning`, nothing worse | weaknesses that do not pay an attacker on their own |
| **B** | only `info` findings | notes, nothing to act on |
| **A** | no findings | nothing found |

So one critical finding gives F, however good the rest of the pool is. Two warnings give the same C
as one. The count of each severity is printed next to the grade.

If the pool is not active (status 2 or higher, so nobody can borrow), the borrowing findings below are
lowered to `warning`: the exposure is real but returns only when the pool is set active again.

## 2. What is read

One read-only snapshot, no transactions:

- the pool's config, status and every reserve (`c_factor`, `l_factor`, `max_util`, `supply_cap`,
  supply and liabilities);
- the pool's oracle: `decimals()` and `lastprice()` for every reserve, exactly as Blend calls them;
- the pool's backstop: its LP tokens, valued at the backstop token's own spot price, and the share
  queued for withdrawal;
- optionally, for each collateral reserve, an analyzer risk card: SDEX order books, classic AMMs,
  Soroswap and Aquarius pools, the oracle's kind and its distance from the market mid.

## 3. The attack it measures

For each collateral reserve (enabled, `c_factor > 0`) the scanner asks the YieldBlox question:
*if the oracle price were pushed k×, how much could be borrowed, and what would the push cost?*

- **k** takes the values in `poolScan.pumpMultiples`: 1.1, 1.25, 1.5, 2, 3, 5, 10 and 100.
- **What can be borrowed:** every other enabled reserve with `l_factor > 0`, up to its `max_util`.
  Borrowing power is `tokens × k × price × c_factor`; a borrow of B uses `B / l_factor`, so the
  highest `l_factor` is taken first.
- **Tokens:** the attacker supplies as many tokens as draining needs, but no more than the room
  under the reserve's `supply_cap`.
- **Cost:** the collateral itself (it is abandoned) plus the net cost of pushing the **cheapest single
  Stellar venue** to k × the fair price (overpayment against fair value).
- **Profit** = borrowed − collateral − push cost.

## 4. Findings and their thresholds

### Critical (grade F)

| Code | When |
| --- | --- |
| `ORACLE_DECIMALS_FAILED` | the oracle's `decimals()` fails |
| `PRICE_MISSING` | `lastprice()` fails or returns no price for a reserve (Blend unwraps it, so every priced action fails) |
| `PRICE_STALE` | a price is older than 24 h (Blend rejects it, error #1210) |
| `PROFITABLE_PUMP` | the attack above makes a profit at some k |

### High (grade D)

| Code | When |
| --- | --- |
| `CHEAP_PUMP` | no k is profitable, but at some k the attack costs less than `k_margin × gain` (`manipulation.k` = 3) |
| `EXPOSURE_UNMEASURED` | no market could be measured, the oracle is not an aggregate, and the supply cap does not stop the 100× case |
| `BACKSTOP_EMPTY` | the backstop is worth less than `backstopEmptyUsd` ($1,000) |

### Warning (grade C)

| Code | When |
| --- | --- |
| `PRICE_AGING` | a price is older than `staleWarnSecs` (1 h) |
| `SUPPLY_CAP_DOES_NOT_BIND` | even with a price cap of `adapter.minCapBps` (2 %), the supply cap leaves the whole pool borrowable (it binds when the cap room is at least `poolScan.capBindsMinShare`, 1 %, below the tokens the drain needs) |
| `DEX_FED_ORACLE` | the collateral is priced from Stellar DEX trades (the YieldBlox feed) |
| `ORACLE_MARKET_DEVIATION` | the oracle price is more than `prices.maxOracleMarketDeviation` (5 %) from the market mid |
| `TOKEN_RED_LINES` | the token's risk card triggers a red line as collateral without an adapter |
| `BACKSTOP_THIN` | the backstop covers less than `backstopMinCoverage` (5 %) of borrowing |
| `BACKSTOP_QUEUED` | `maxQ4wShare` (30 %) or more of the backstop is queued for withdrawal |
| `POOL_NOT_ACTIVE` | the pool is frozen or not yet active (status 4, 5 or 6) |

### Info (grade B)

| Code | When |
| --- | --- |
| `POOL_NOT_ACTIVE` | the pool is on ice (status 2 or 3) |
| `RESERVE_DISABLED` | a reserve is disabled |
| `NOTHING_TO_BORROW` | nothing can be borrowed against the collateral right now |
| `DEEP_MARKET_NOT_COSTED` | a deep market (`deepMarketAssets`, e.g. XLM, USDC) was not costed |
| `ADAPTER_BOUND` | with a 2 % price cap the supply cap would bound the loss |
| `BACKSTOP_UNKNOWN` | the backstop could not be read |

## 5. Assumptions and limits

The scanner prints these with every report.

- Oracle prices are taken as USD.
- The attacker can buy the collateral at the fair price; holder concentration may make that harder.
- Pushing the price costs the cheapest single venue's overpayment. Only Stellar venues are costed;
  an oracle that aggregates off-chain venues is not costed.
- One snapshot: no history of parameter changes, queued reserve changes or past liquidations.
- Interest during the attack, liquidation auctions and the 1.0000100 health-factor margin are ignored.
- Downward manipulation (forcing liquidations) is not scored. Note that the AegisFi adapter passes
  every drop at once so liquidations keep running (D14): it bounds the upward side only. The risk
  engine measures the cost of a push down separately (`DOWNWARD_BOUND` / `DOWNWARD_UNBOUNDED`).
- A failed simulation of a contract call counts as a finding; a transport error (for example
  HTTP 429) stops the scan instead of producing a grade.
