# AegisFi

AegisFi is a safety layer for using tokenized real-world assets (RWAs) on Stellar
as collateral in **Blend v2** lending pools. **Testnet only.**

It has two parts:

1. **Off-chain analysis (TypeScript):** token and issuer analysis, a risk engine
   that recommends Blend pool and reserve parameters, and a stress-test simulator.
2. **On-chain AegisFi Oracle Adapter (Soroban / Rust):** set as the Blend pool's
   oracle. It reads the price from a source oracle (Reflector on mainnet, a mock
   on testnet), checks it, and only then returns it to the pool.

**Core claim:** in a pool that prices through AegisFi, however far the source
price is pushed **up**, the debt that can be drawn against the RWA collateral is
bounded by

```
B_max = supply_cap × price_cap × c_factor
```

It holds when the debt asset (USDC) is in `Fixed` mode and keeps its peg, the
pool admin and the adapter admin (both multisig, both behind 7-day locks) do
not raise the parameters, and a keeper pokes the adapter. It does **not** bound
a push **down**: one pushed-down record passes at once and can liquidate thin
margins (D12, D14). Details: `docs/THREAT-MODEL.md` §2, `docs/decisions/D16.md`.

**Reference incident:** YieldBlox, 22 February 2026. An attacker supplied 13,003
USTRY (about $1.05 each) and, using a manipulated Reflector price, borrowed
1,000,196.70 USDC. Total losses were about $10–11M. Blend's code had no bug;
the pool's configuration did. With AegisFi's cap ($1.071) and `c_factor` 0.80
the same position could borrow about 11,100 USDC.

## How the adapter checks a price

`lastprice(asset)` for an asset in `Guarded` mode:

1. Read `lastprice` from the source oracle. No price, or the source fails → `None`.
2. Older than `max_age_secs`, or timestamped in the future → `None` (staleness).
3. `price <= 0` → `None`.
4. Up to `ref × (1 + hard_band)` → clamped to `ref × (1 + cap)` if above it,
   else unchanged.
5. Below the band nothing is held back (D14): the price passes at once and
   unchanged, so liquidations run when value really falls; under
   `ref × (1 − low_band)` the adapter emits `price_below_band` for the monitor.
6. Above the hard band (D11, D15): the **last good price**, i.e. the newest
   record not above the band, from the source's last 12 records inside
   `window_secs` or from the adapter's stored last good price (written by every
   fresh read and by `poke`, used while under 24 h old), clamped to the cap.
   With none, the cap price. Never `None`: a pump held above the band cannot
   halt liquidations. The adapter emits `price_above_band`.

The design decisions are in [docs/decisions](docs/decisions/README.md).

Governance (D6, D10; see [GOVERNANCE.md](GOVERNANCE.md)): the admin is an M-of-N
multisig and the trust root, since it sets `ref_price`. A configured asset's
config, the source oracle and the guardian change only after a **7-day**
queue; `ref_price` moves down at once and up by at most `max_ref_step_bps`
per `min_ref_interval_secs` (D13, D14). A separate **guardian** key can stop new
borrowing (through the pool guard, `contracts/pool-guard`, which puts the Blend
pool on ice; liquidations keep running) and cancel queued config, source and
ref-updater changes, but never its own replacement. The adapter itself has no
pause (D15). Admin transfer takes two steps (`set_admin`, then
`accept_admin`). There is no upgrade function.

The source timestamp is returned unchanged, so Blend's own 24 h check still
applies. The debt asset (USDC) uses `Fixed` mode: it always returns `ref_price`
(1.0) with the current ledger time and never reads the source; the monitor
alerts when the source's USDC price leaves $0.99–$1.01. An asset with no
config returns `None`, and so does a missing, stale or non-positive source
price. Every price the adapter returns is at most `ref_price × (1 + cap)`.

Read [docs/INTERFACES.md](docs/INTERFACES.md) first: it records what Blend v2
actually calls on its oracle, verified from source, and the design consequences
(for example, returning `None` reverts the whole Blend transaction, liquidations included).

## Repository layout

```
contracts/aegis-adapter   Soroban adapter (SEP-40)                       Phase 2
contracts/mock-oracle     Testnet SEP-40 oracle with admin-set prices    Phase 2
contracts/pool-guard      Blend pool admin: guardian stops borrowing     D15
packages/analyzer         Issuer flags, SAC check, SDEX/AMM depth        Phase 1
packages/risk-engine      Parameter recommendations, manipulation cost   Phase 3
packages/simulator        Stress tests using the adapter's exact logic   Phase 5
apps/web                  Next.js + Freighter UI                         Phase 6
scripts/testnet           End-to-end testnet deployment                  Phase 4
docs/                     INTERFACES.md and design notes
```

pnpm workspaces for TypeScript, a Cargo workspace for the contracts.

## Prerequisites

| Tool | Version | Notes |
| --- | --- | --- |
| Node.js | ≥ 24 | |
| pnpm | 12.26.0 | must be on `PATH` for the root scripts: `corepack enable` (admin shell) or `npm i -g pnpm@12.26.0` |
| Rust | 1.100.1 | pinned in `rust-toolchain.toml`; rustup installs it on first use |
| wasm target | `wasm32v1-none` | required by soroban-sdk ≥ 23; installed via `rust-toolchain.toml` |
| Stellar CLI | 30.0.1 | matches testnet protocol 30; Windows: `winget install Stellar.StellarCLI` |

**Windows note:** without the Visual Studio C++ Build Tools, install rustup with
the GNU host (`rustup-init.exe --default-host x86_64-pc-windows-gnu`). It ships
its own linker, and both `cargo test` and `stellar contract build` work with it.

## Commands

```sh
pnpm install                   # install TS dependencies
pnpm test                      # run all TS package tests (vitest)
pnpm typecheck                 # tsc --noEmit in every package
pnpm build                     # emit dist/ for every TS package
stellar contract build         # build contract wasm into target/wasm32v1-none/release
cargo test --workspace         # run contract unit tests (needs the wasm build first)
```

The adapter's tests load `mock_oracle.wasm` with `contractimport!`, so run
`stellar contract build` before `cargo test` (`pnpm test:contracts` does both).
A crate dependency on the mock would be simpler, but its native cdylib does not
link on Windows GNU ("export ordinal too large").

Without pnpm on `PATH`, call the recursive form directly, e.g.
`corepack pnpm -r --if-present run test`.

Copy `.env.example` to `.env` for testnet keys. `.env` is git-ignored.

## Analyzer (Phase 1)

Prints a risk card JSON (schema 1.4.0) for one token: token type (SAC or
custom contract), issuer flags, how many keys each issuer power needs, SAC
admin, the issuer's stellar.toml (SEP-1: listed, reserve attestation, SEP-8),
holders and concentration, SDEX depth, classic, Soroswap and Aquarius AMM
pools, 7-day volume and volatility (with a 95 % upper bound, fat-tail and
sparse-data measures), the oracle price and its kind, the four red lines and a
liquidation-suitability verdict.
Read-only on both networks; mainnet is used only to inspect real tokens.

```sh
cd packages/analyzer
pnpm run analyze --network mainnet \
  --asset USTRY:GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC \
  --asset-class tokenized_treasury --out ustry.json
pnpm run analyze --network mainnet --contract C... --uses-adapter true
pnpm run analyze --help
```

Planned-setup inputs (`--uses-adapter`, `--liquidator-auth-planned`,
`--contract-reviewed`, `--reference-nav`) decide the red lines that depend on
how the pool will be set up; undeclared ones make the verdict `NEEDS_INPUT`.
Exit code 2 means bad input. Example output:
[`packages/analyzer/examples/ustry-mainnet.json`](packages/analyzer/examples/ustry-mainnet.json).

## Testnet deployment (Phase 2)

```sh
stellar contract build
node scripts/testnet/src/deploy-oracles.ts   # --force to redeploy
```

Deploys `mock-oracle` and `aegis-adapter` (source = the mock) and writes their
IDs to `.env`. With an empty `ADMIN_SECRET` it generates and funds a new
testnet key, saved only in `.env`. Details:
[`scripts/testnet/README.md`](scripts/testnet/README.md).

Current deployment (testnet, 2026-12-06, after D14):

| Contract | Address |
| --- | --- |
| mock-oracle | [`CBYROHVWABLMB3TZYWQWVAL6GVILTWWFT6AEVFTQDQCOQEU23DE26RKI`](https://stellar.expert/explorer/testnet/contract/CBYROHVWABLMB3TZYWQWVAL6GVILTWWFT6AEVFTQDQCOQEU23DE26RKI) |
| aegis-adapter | [`CDAL5R33VYER5766HLBLSJ5TDXZ2PNNNYVZCNEBAOHNJIYYUPMPSKKXV`](https://stellar.expert/explorer/testnet/contract/CDAL5R33VYER5766HLBLSJ5TDXZ2PNNNYVZCNEBAOHNJIYYUPMPSKKXV) |

The adapter (wasm `ab5974bb…`) has the guardian
`GBXB5ODYGC5Y25UAJASI6HP7DBFQMVTGAUAPSKVUXDQSNSOTRXTRBE6Y`; its assets are
configured by the Phase 4 setup. The adapter's admin is the 2-of-3 multisig
[`GCL2ZX4IDJ4OTZOD6R63MM4QAJXOU2EE6DCMHLZNXM5Q2AH2AK7WPGAY`](https://stellar.expert/explorer/testnet/account/GCL2ZX4IDJ4OTZOD6R63MM4QAJXOU2EE6DCMHLZNXM5Q2AH2AK7WPGAY)
(the mock oracle keeps the single deploy key).

## Testnet pool (Phase 4)

```sh
node --conditions=aegisfi-source scripts/testnet/src/setup-pool.ts   # or: pnpm setup:pool
```

One script builds an AegisFi-guarded Blend v2 pool on testnet, in ten logged
and verified steps: mock RWA (AUTH_REQUIRED + clawback), mock oracle price,
adapter configs (multisig), our own Blend v2 stack from blend-utils' wasm
with the pool's oracle = adapter, the risk engine's reserve parameters,
backstop LP up to the threshold, activation, authorization of the pool and a
demo liquidator on the RWA SAC, a demo borrow, and the pool admin handed to
the multisig. Pool: [`CDCX3V4FMACLT3AJYL6GLIVZNN2OGPONCFOXXMS3QYRHAYVDDDT3PIG2`](https://stellar.expert/explorer/testnet/contract/CDCX3V4FMACLT3AJYL6GLIVZNN2OGPONCFOXXMS3QYRHAYVDDDT3PIG2).
Details: [`scripts/testnet/README.md`](scripts/testnet/README.md), docs/INTERFACES.md §17.

## Risk engine (Phase 3)

Turns an analyzer risk card (schema 1.1+) and two user assumptions
(liquidation time, target pool size) into Blend and adapter parameters, each
with a rationale. Every coefficient is in
[`packages/risk-engine/config/risk-config.json`](packages/risk-engine/config/risk-config.json).

```sh
cd packages/risk-engine
pnpm run recommend --card ../analyzer/examples/ustry-mainnet.json   --liquidation-days 1 --pool-size-usd 1000000 --uses-adapter true   --reference-nav 1.08 --backstop-usd 62500 --out report.json
```

- The issuer's NAV is required for NAV-backed classes (`--reference-nav`); it
  becomes `ref_price`. An oracle more than 20 % away from it blocks the
  recommendation.
- If the issuer can freeze or claw back, `--backstop-usd` is required and
  `supply_cap` is sized so the backstop covers a permanent freeze of B_max.

- Red lines are re-checked with the declared setup; a triggered one gives
  `NOT_ELIGIBLE` ("this token cannot be collateral") and no parameters.
- `c_factor = 1 − (h_vol + h_liq + h_iss)`, never above the limit at which
  pushing the price to the cap pays: `(1 + cap) × c_factor ≤ 1 − stress drop − margin`.
- `supply_cap` = smallest of: what the market absorbs within the slippage limit,
  what the pool can lend against, the `cost ≥ k × gain` manipulation rule and
  the backstop (jump risk).
- Adapter: cap, hard band, low band, confirmation window, max age and the
  daily `ref_price` step, each with its reason.
- Downward bound (D12): the HF above which only a push held for the window can
  liquidate, and whether that push costs ≥ k × what it takes. Reported
  (`DOWNWARD_BOUND` / `DOWNWARD_UNBOUNDED`), not enforced: `B_max` covers only
  the upward side.
- h_vol uses the 95 % upper bound of σ and a fat-tail z (Student-t matched to
  the observed kurtosis); thin trading gives `VOLATILITY_SPARSE_DATA`.
- Manipulation cost is computed per venue (SDEX pairs, classic, Soroswap and Aquarius AMMs) from the
  card's raw order book levels and AMM reserves; the cheapest venue is the lower bound.

Example output: [`packages/risk-engine/examples/ustry-mainnet-report.json`](packages/risk-engine/examples/ustry-mainnet-report.json).

### Pool scan (existing Blend pools)

A read-only safety score for pools already on chain: oracle prices and their
age, what a k× pump of each collateral's oracle price could borrow and what it
would cost on the cheapest Stellar venue, supply caps, and the backstop the
pool stores. Grades A–F; exit 1 for D or F.

```sh
pnpm scan-pool --network mainnet --pool YieldBloxV2 --pool FixedV2 --out scan.json
```

Live result (2026-12-05): both mainnet v2 pools are on ice and report to a
backstop whose LP token is worth $0; grade D. Details: docs/INTERFACES.md §21.6,
example [`packages/risk-engine/examples/blend-mainnet-scan.json`](packages/risk-engine/examples/blend-mainnet-scan.json).

## Stress tests (Phase 5)

```sh
pnpm simulate -- --out report.json     # or: cd packages/simulator && pnpm run simulate
```

`packages/simulator` prices every scenario through a line-for-line TypeScript
copy of the adapter (`src/adapter.ts`). Parity is tested, not assumed: a
contract test runs 2,490 price checks, 680 `lastprice` calls and 218 config
validations through the real contract and writes them to
`test/fixtures/adapter-vectors.json`; the Rust test fails if the fixture is
stale and the TS test replays every vector.

Inputs: the risk engine's report (pool and adapter parameters), the analyzer
card (order book and AMM depth for liquidations and push costs) and
[`config/sim-config.json`](packages/simulator/config/sim-config.json): 50
positions with health factors 1.05–2.0, the Phase 4 backstop, scenario knobs.
Each scenario yields chart-ready columns (`chart.x`, `liquidatedPositions`,
`badDebtUsd`, `backstopCoverage`) per variant, with and without the adapter.

USTRY report (c_factor 0.83, supply cap 68,000, B_max $62,174; 50 positions,
$36,533 borrowed, backstop $62,501):

| Scenario | AegisFi adapter | No adapter |
| --- | --- | --- |
| Price −5 / −15 / −30 % | 1 / 7 / 20 liquidated, bad debt 0 / 0 / 513 | same (downward moves pass) |
| Oracle stale 6 h, market −15 % | `None` after 15 min: 5 positions blocked until the feed resumes | stale price accepted |
| Pushed 10× / 100× | capped at 1.1016: borrow 7.3k, no bad debt | borrows 71.7k / 463.5k (pool to max_util), backstop covers 99 % / 14 % |
| Pushed to the band edge | capped at 1.1016: borrow 7.3k, no bad debt | — |
| Issuer freeze, permanent | bad debt = all debt (36.5k), covered by the backstop | same |
| YieldBlox replay | 11,140.97 USDC with any band (never above the cap) | 1,000,196.70 USDC, bad debt 986.7k |
| Breaker attack (2× pump over a −8 % fall, 6 h) | 2 liquidated, as without the attack (window and D15) | 0: liquidations stop for 6 h |
| Pump held above the band 3 h (D15) | adapter read before: 2 of 2 underwater stay liquidatable throughout; nobody read it: the cap after 55 min | 0 liquidatable for 3 h |
| Downward push −25 %, 1 record | passes at once (D14), as without the adapter | same |
| Cascade after −8 % | half liquidated after 300 s, as without the adapter (D14) | 300 s |
| Backstop, BLND −50 % / −80 % | covers 57.7 % / 27.7 % of a freeze at B_max | — |

Also: NAV moves with a stale `ref_price`, interest accrual over a year, and
Blend's liquidation auction (lot ramp, bid decay, partial fills).

Example output: [`packages/simulator/examples/simulation-report.json`](packages/simulator/examples/simulation-report.json).
Model notes and limits: docs/INTERFACES.md §18.

## Web app (Phase 6)

```sh
corepack pnpm --filter @aegisfi/web dev      # http://127.0.0.1:3000 (loopback only)
```

Four screens: (1) token analysis and risk card, (2) parameter recommendations
with their reasons, editable and re-checked with the contracts' limits, (3) stress
tests and the YieldBlox comparison, (4) a Blend v2 pool deployed on testnet with
the AegisFi adapter as oracle, each step signed in Freighter. Secret keys stay on
the server. Details, env flags and the local test signer:
[`apps/web/README.md`](apps/web/README.md), docs/INTERFACES.md §19.

A second tab, **Scan an existing Blend pool**, runs the pool scan
(`POST /api/scan-pool`, read-only) for a named mainnet pool or any pool
address, with an offline option that loads the committed mainnet scan.

Demo run (2026-12-05, after the second audit): pool `CDCZXXUHIZVS3TE33VVJ6VDKWYEUV5B6WKFTK57Z2A6CIIX65URNJGUH`; earlier (2026-12-04): `CBY6NMMS6JO3REVNCYFZPA5GSTUW4SV5RGIIMHOWZAQPJPENJNE3KS2L`,
status 0, oracle = adapter, deployed from the browser in 10 steps.

## Governance, threat model, pilot

- [GOVERNANCE.md](GOVERNANCE.md): roles, delays, procedures, key compromise.
- [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md): the claim, trust assumptions,
  attacks and mitigations, invariants and how to reproduce (audit preparation).
- [docs/PILOT.md](docs/PILOT.md): a draft testnet pilot with an issuer and a
  pool curator.
- CI: [.github/workflows/ci.yml](.github/workflows/ci.yml).
- Site claims: `pnpm proof` runs the tests behind each statement of the
  "What the tests show" section (`scripts/proof/claims.json`) and writes
  `apps/web/data/proof.json`; the badges, dates and the `/proof` page come from
  that file, never from hand-typed text. CI runs it with `--check`.
- One-shot status check of the testnet adapter and pool: `pnpm status`
  (`--adapter`, `--pool`, `--json`, `--out`). Exit 1 on an alert.
- Continuous monitor: `pnpm monitor` polls every 60 s, reads every adapter
  event, tracks `None` streaks, sustained deviation from `ref_price` and
  parameter changes, and alerts to stdout, a JSONL log and an optional
  Slack/Discord webhook (`AEGIS_MONITOR_WEBHOOK_URL`). `pnpm monitor --once` for
  a scheduler. Findings and procedures: GOVERNANCE.md §4.
- Keeper (D15): `pnpm keeper` keeps the adapter's stored last good price
  fresh by calling `poke(asset)`, so a pump held above the band past the
  window is answered with an honest price instead of the cap. `--once`,
  `--dry-run`, `--interval`, `--refresh`; key `KEEPER_SECRET` (fees only).

## Rules

- Testnet only. No mainnet deployment in this version.
- The system only **recommends**. Nothing is deployed or configured without the
  user's explicit approval.
- Out of scope for this version: TWAP, multi-source pricing, mainnet
  deployment.

## Status

| Phase | Scope | Status |
| --- | --- | --- |
| 0 | Monorepo skeleton, interface research (`docs/INTERFACES.md`) | done |
| 1 | `analyzer` | done |
| 2 | `mock-oracle`, `aegis-adapter` | done |
| 3 | `risk-engine` | done |
| 4 | `scripts/testnet` end-to-end | done |
| 5 | `simulator` and YieldBlox replay | done |
| 6 | `apps/web` | done |
| Audit | Confirmation window, timelocks and guardian, NAV and backstop inputs, SEP-1, holders, Soroswap, 7 new scenarios, web hardening, CI, governance docs (docs/INTERFACES.md §20) | done |
| Gaps | Aquarius AMM, volatility upper bound and fat tails, `pnpm status`, pilot liquidator/revenue notes, CI wasm build fix, `pnpm scan-pool` for existing Blend pools (docs/INTERFACES.md §21) | done |
