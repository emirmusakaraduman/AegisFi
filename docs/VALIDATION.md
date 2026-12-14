# Quantitative validation

What the numbers are checked against, and what they cannot tell you. Three
independent checks, each with tests that run in CI and a claim on the site's
proof page (`scripts/proof/claims.json`).

## 1. Stress scenarios (simulator)

`pnpm --filter @aegisfi/simulator simulate` (main report, 23 scenarios) and
`... simulate --extended` (extended report 1.1.0, 9 scenarios). Every price goes
through a line-for-line copy of the adapter, held equal to the Rust code by
about 12,700 parity vectors. The extended suite includes:

- **flash-push**: the source is pushed for one record and falls back. The
  adapter never answers above the cap price; with the confirmation window the
  answer stays at the honest price; the raw source answers the pushed price.
- **usdc-depeg**: USDC is fixed at 1 USD (D2). The scenario counts the
  positions the pool and the real market disagree on when USDC moves 0.80 to
  1.25. Above 1 positions are hidden from liquidation; below 1 the loss falls on
  lenders. This is the accepted risk that the monitor's `FIXED_PEG_BREAK`
  alarm exists for.
- **sensitivity**: the borrow bound `supply_cap × cap price × c_factor` is
  linear in every parameter. A ref price that is 10% wrong moves it by 10%.

## 2. Backtest on real market history

`pnpm --filter @aegisfi/simulator simulate --backtest` replays the risk
parameters on `packages/simulator/data/ustry-usdc-daily.json`: 396 daily candles
of USTRY/USDC from Stellar mainnet (Horizon `trade_aggregations`, SDEX and AMM
trades, 2025-11-04 to 2026-12-04, no missing day).

- **Volatility haircut.** Walking forward with a 30-day σ, a one-day horizon
  was breached in 3 of 365 windows (a short window underestimates σ after a
  quiet spell). The risk report's own haircut (σ at the upper confidence bound,
  fat-tail z 2.63: 1.66% for one day) was breached in none; the worst realized
  one-day loss was 0.72%. c_factor 0.83 leaves 17% for all haircuts together.
- **Reference price and bands.** Against a reference up to 90 days old the
  honest price moved at most +1.47% / -0.73%. No honest day would have tripped
  the confirmation window (10%), the hard band (20%) or the cap (2%) at any
  tested age; a reference older than 152 days would have clipped an honest
  price at the cap. That is the number behind refreshing `ref_price` at least
  every few months, and it matches the 7-day queue and the `ref_updater` steps.

**Limits.** The sample is calm (daily σ 0.10%, worst day 0.79%) and holds no
stress event. It shows the parameters are not too tight and that the
calibration is not contradicted by data; it cannot show that they are enough in
a crisis. That is what the stress scenarios are for. Candles are daily, not
hourly, and USTRY is the only asset with a committed history.

Refresh the data (read-only, public Horizon):

```text
GET https://horizon.stellar.org/trade_aggregations
    ?base_asset_type=credit_alphanum12&base_asset_code=USTRY&base_asset_issuer=<issuer in the card>
    &counter_asset_type=credit_alphanum4&counter_asset_code=USDC&counter_asset_issuer=<USDC issuer>
    &resolution=86400000&order=asc&limit=200&start_time=<ms>&end_time=<ms>
```

Keep `close`, `open`, `high`, `low` and `trade_count`; the loader rejects a file
with a missing day, too few candles or a non-positive price.

## 3. The real Blend v2 pool

`contracts/aegis-adapter/src/test/blend_pool.rs` registers the vendored
`pool.wasm` (`scripts/testnet/wasm/blend/`, hash in SOURCES.md, the file the
testnet pool runs) in the contract test environment, with the adapter as its
oracle. A lender supplies 2,000,000 USDC; a borrower supplies 13,003 USTRY and
borrows. The pool, not a copy of its formula, decides:

| Source price | No adapter | Adapter |
| --- | --- | --- |
| honest | borrow limit 10,923 USDC | same |
| ×100 pushed | lends 1,000,000 USDC | refuses above 11,141 USDC (the bound) |
| ×2 to ×1,000 pushed | lends accordingly | the same bound every time |
| source silent 2 h | n/a | the pool reverts the borrow (Blend `InvalidPrice`) |

Only the backstop is a stand-in: the pool reads its size when the status is set,
and the real one needs a comet LP token and an emitter that this test has no use
for. The bound is bracketed by ±0.1% because Blend's health check keeps a small
buffer.
