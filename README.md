<div align="center">

<img src="apps/web/public/logo.png" alt="AegisFi shield logo" width="110">

# AegisFi

### A safety layer for tokenized real-world assets used as collateral on Stellar

However far a price feed is pushed **up**, the debt that can be drawn against an RWA token in a Blend v2 pool stays bounded. AegisFi analyzes the token, recommends the pool parameters, stress-tests them, and puts a checking oracle in front of the pool.

![Network](https://img.shields.io/badge/network-Stellar%20testnet-7d00ff?logo=stellar&logoColor=white)
![Soroban](https://img.shields.io/badge/contracts-Soroban%20%2F%20Rust-orange?logo=rust)
![TypeScript](https://img.shields.io/badge/analysis-TypeScript-3178c6?logo=typescript&logoColor=white)
![Next.js](https://img.shields.io/badge/app-Next.js%2016-black?logo=nextdotjs)
![Lending](https://img.shields.io/badge/lending-Blend%20v2-1f9d6b)
![Status](https://img.shields.io/badge/status-unaudited-red)
[![CI](https://github.com/emirmusakaraduman/AegisFi/actions/workflows/ci.yml/badge.svg)](https://github.com/emirmusakaraduman/AegisFi/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/emirmusakaraduman/AegisFi?display_name=tag&color=7d00ff)](https://github.com/emirmusakaraduman/AegisFi/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Live demo](https://img.shields.io/badge/live%20demo-aegisfi--nu.vercel.app-7d00ff)](https://aegisfi-nu.vercel.app)
[![Proof](https://img.shields.io/badge/claims-%2Fproof-1f9d6b)](https://aegisfi-nu.vercel.app/proof)

**[Core claim](#the-core-claim)** · **[The YieldBlox replay](#the-yieldblox-replay)** · **[Quick start](#quick-start)** · **[Design decisions](docs/decisions/README.md)** · **[Threat model](docs/security/THREAT-MODEL.md)** · **[Governance](GOVERNANCE.md)**

</div>

> [!WARNING]
> **Unaudited. Testnet only. Not financial advice.**
> AegisFi went through several rounds of *internal* review ([`docs/security/THREAT-MODEL.md`](docs/security/THREAT-MODEL.md), [`docs/security/AUDIT.md`](docs/security/AUDIT.md)). No independent security firm has reviewed it. Do not deploy it to mainnet or use it with real funds. The system only **recommends**: nothing is deployed or configured without explicit user approval, and every transaction is signed in the user's own wallet.


<div align="center">

<img src="docs/screenshots/hero.png" alt="AegisFi landing page: the price can lie, your borrowing cap holds" width="860">

<sub>The landing page: the USTRY price check as the adapter answers it.</sub>

<img src="docs/screenshots/yieldblox-comparison.png" alt="The YieldBlox replay: $1,000,196.70 borrowed without a guard, $11,140.97 with AegisFi" width="860">

<sub>The YieldBlox replay: one manipulated price, two outcomes.</sub>

<img src="docs/screenshots/workbench-stress-summary.png" alt="Workbench stress-test summary: one row per scenario, with and without AegisFi" width="620">

<sub>The workbench stress-test summary (23 scenarios).</sub>

</div>

## See it working

| Experience | Link |
|---|---|
| **Live workbench** | [aegisfi-nu.vercel.app](https://aegisfi-nu.vercel.app) |
| **Demo video (about 90 seconds)** | [Watch on YouTube](https://youtu.be/le5roYriM4w) |
| **What the tests prove** | [`/proof`](https://aegisfi-nu.vercel.app/proof), each claim bound to named tests |
| **Guarded testnet pool** | [Open on stellar.expert](https://stellar.expert/explorer/testnet/contract/CBBKQF7BAW2PY62QL7TBLZWHHSVFHDHZ5TXCGGF3IJCWM65WYH67G4VB) |
| **Deployment record** | [`artifacts/deployment.json`](artifacts/deployment.json), with wasm hashes read from chain |
| **15-minute walkthrough** | [`docs/project/DEMO.md`](docs/project/DEMO.md) |

---

## Table of contents

1. [Why AegisFi](#why-aegisfi)
2. [The core claim](#the-core-claim)
3. [The YieldBlox replay](#the-yieldblox-replay)
4. [At a glance](#at-a-glance)
5. [How it works](#how-it-works)
6. [Architecture](#architecture)
7. [The oracle adapter](#the-oracle-adapter)
8. [Off-chain tools](#off-chain-tools)
9. [The workbench (web app)](#the-workbench-web-app)
10. [Operating a guarded pool](#operating-a-guarded-pool)
11. [Security model](#security-model)
12. [Built with Stellar](#built-with-stellar)
13. [Deployed addresses (testnet)](#deployed-addresses-testnet)
14. [Quick start](#quick-start)
15. [Testing](#testing)
16. [Repository layout](#repository-layout)
17. [Documentation map](#documentation-map)
18. [Status and roadmap](#status-and-roadmap)
19. [Known limitations](#known-limitations)
20. [Contributors](#contributors)
21. [License](#license)

---

## Why AegisFi

Tokenized treasuries, money-market funds and other real-world assets are arriving on Stellar, and lending pools want to accept them as collateral. Most of these tokens trade in **thin markets**, so the price a pool reads can be moved by one trader at almost no cost.

On **22 February 2026** that is exactly what happened to a Blend v2 pool. An attacker supplied 13,003 USTRY (about $1.05 each), pushed the Reflector price up, and borrowed **1,000,196.70 USDC** against it. Total losses were about **$10–11 million**. Blend's code had no bug: the *pool's configuration* did. Blend lets a pool use a custom oracle, and the oracle was the weak point.

AegisFi makes that class of failure structurally bounded:

| Layer | What it does |
|---|---|
| **Analyzer** | Reads the token, its issuer powers (freeze, clawback), markets, AMMs and oracle, and says whether it can be collateral at all. |
| **Risk engine** | Turns the analysis into Blend pool and reserve parameters, each with a written reason, and prices the cost of manipulating the market. |
| **Simulator** | Runs the parameters through 23 stress scenarios, with and without the adapter, using the contract's exact logic. |
| **Oracle adapter** | A Soroban contract set as the pool's oracle. It reads the source price, checks it, and only then returns it to Blend. |
| **Pool guard** | The pool's admin contract: a guardian key can stop new borrowing at once, while every other change waits behind a multisig and a 7-day queue. |
| **Workbench** | A web app that walks through all of it and deploys a guarded pool on testnet, signed in Freighter. |

## The core claim

In a pool that prices through AegisFi, no matter how far the source price is pushed **up**, the debt that can be drawn against the RWA collateral is bounded by

```
B_max  =  supply_cap  ×  price_cap  ×  c_factor
```

Exactly, in USDC: `B_max = supply_cap × price_cap × c_factor × l_factor_debt / price_debt`. USDC is in `Fixed` mode, so `price_debt` is 1 and `l_factor_debt` is the USDC reserve's own factor (1 on our testnet pool); `docs/operations/MAINNET.md` has the derivation.

This holds under stated conditions, and the repository is explicit about them:

- the debt asset (USDC) is in `Fixed` mode and keeps its $1 peg;
- the pool admin and the adapter admin (both multisigs, both behind 7-day locks) do not raise the parameters;
- a keeper keeps the adapter's stored last good price fresh.

It does **not** bound a price pushed **down**. A real fall must be able to liquidate, so a falling price passes through at once, which also means one cheap pushed-down record can liquidate thinly margined borrowers. That limit is measured and alerted, not hidden: see [Known limitations](#known-limitations) and [decision D12](docs/decisions/D12.md).

## The YieldBlox replay

The simulator replays the incident through the adapter's logic, with the figures below taken from the committed [simulation report](packages/simulator/examples/simulation-report.json):

| | No adapter | With AegisFi |
|---|---|---|
| Price the pool reads | the manipulated source price (about 100×) | capped at **$1.071** |
| USDC an attacker can borrow | **1,000,196.70** | **11,140.97** |
| Bad debt | about 986.7k | **0** |

The cap is `ref_price × (1 + cap)`, with the reference price set to the issuer's published NAV. The attack is no longer profitable at any pump size, which is the point: the defense does not depend on guessing the attacker's budget.

## At a glance

| | |
|---|---|
| **Chain** | Stellar, Soroban smart contracts (soroban-sdk 30, Rust 1.100.1), protocol 30 testnet |
| **Lending protocol** | Blend v2, used unmodified; AegisFi only supplies the pool's oracle and admin |
| **Price source** | Any SEP-40 oracle (Reflector Pulse on mainnet, a mock on testnet) |
| **Oracle interface** | Blend calls only `decimals()` and `lastprice(asset)`; the adapter implements both exactly |
| **Governance** | Adapter admin: 2-of-3 multisig. Config, source oracle and guardian change only through a **7-day queue**. No upgrade function. |
| **Fast brakes** | A guardian key can stop new borrowing, revoke the reference-price key, or cancel a queued change. It can never cancel its own replacement. |
| **Stress tests** | 23 scenarios, each run with and without the adapter |
| **Tests** | Rust contract tests, TypeScript package tests, adapter ↔ simulator parity vectors, a browser end-to-end test with a wallet protocol stand-in |
| **Claims on the site** | Every statement on the "What the tests show" section is bound to named tests by `pnpm proof` |

## How it works

```mermaid
flowchart LR
  A["1. Analyze<br/>issuer flags, SAC,<br/>markets, oracle"] --> B["2. Recommend<br/>Blend + adapter<br/>parameters"]
  B --> C["3. Stress-test<br/>23 scenarios,<br/>with / without adapter"]
  C --> D["4. Deploy on testnet<br/>pool + adapter + guard<br/>signed in your wallet"]
  D --> E["5. Operate<br/>keeper, monitor,<br/>guardian brakes"]
```

1. **Analyze a token.** The analyzer reads the issuer's flags (freeze, clawback, authorization), the Stellar Asset Contract, the order book and AMM depth, holder concentration, the issuer's `stellar.toml`, and the price an oracle quotes. Red lines turn "this token cannot be collateral" into a hard answer instead of a recommendation.
2. **Get parameters.** The risk engine derives `c_factor`, `supply_cap`, `l_factor`, `max_util`, `min_collateral` and the adapter's bands, each with its reason. Every coefficient lives in [`risk-config.json`](packages/risk-engine/config/risk-config.json).
3. **Stress-test them.** The simulator runs a synthetic portfolio of 50 positions through attacks, market moves, issuer events and feed failures.
4. **Deploy.** A Blend v2 pool with the adapter as its oracle is built step by step on testnet. The server prepares each transaction; the wallet signs it.
5. **Operate.** A keeper refreshes the stored price, a monitor watches the adapter and the pool, and a guardian key can stop new borrowing in one transaction.

## Architecture

```mermaid
flowchart TB
  SRC[("Source oracle<br/>SEP-40<br/>Reflector Pulse / mock")]
  NAV[("NAV feed (optional)<br/>second, independent source")]

  subgraph CHAIN["Stellar (Soroban)"]
    direction TB
    AD["aegis-adapter<br/>checks every price"]
    POOL["Blend v2 pool<br/>(unmodified)"]
    PG["pool-guard<br/>the pool's admin"]
    AD -->|"decimals, lastprice"| POOL
    PG -->|"set_status, queue_set_reserve"| POOL
    PG -.->|"reads guardian"| AD
  end

  SRC --> AD
  NAV -.-> AD

  subgraph OFF["Off-chain (TypeScript)"]
    direction LR
    AN["analyzer"] --> RE["risk-engine"] --> SIM["simulator<br/>(adapter logic copy)"]
  end

  WEB["apps/web<br/>workbench + Freighter"]
  KP["keeper<br/>poke(asset)"]
  MON["monitor<br/>alerts"]
  MS["2-of-3 multisig<br/>admin"]
  GU["guardian key"]

  OFF --> WEB
  WEB -->|"you sign"| CHAIN
  KP --> AD
  MON -.->|"reads events"| CHAIN
  MS -.->|"admin, 7-day queue"| CHAIN
  GU -.->|"pause borrowing, cancel"| PG
```

The Blend pool is untouched. AegisFi plugs in at the two places Blend already allows: the **oracle address** (the adapter) and the **pool admin** (the pool guard). The simulator contains a line-for-line TypeScript copy of the adapter, and a parity test proves the copy and the contract agree (see [Testing](#testing)).

## The oracle adapter

Blend v2 calls exactly two functions on its oracle: `decimals() -> u32` and `lastprice(Asset::Stellar(address)) -> Option<PriceData>`. It reads the price once per transaction and **reverts the whole transaction if the oracle returns `None`**. That makes `None` dangerous: it halts borrowing, withdrawals, and liquidations for everyone holding that asset. The adapter is therefore built to *answer*, not to stay silent.

How `lastprice(asset)` decides, for an asset in `Guarded` mode:

```mermaid
flowchart TD
  S["Read lastprice from the source"] --> OK{"fresh and positive?"}
  OK -- "no" --> SB{"standby enabled and<br/>NAV + stored price usable?"}
  SB -- "yes" --> SBP["bounded standby price"]
  SB -- "no" --> NONE["None (feed is the problem)"]
  OK -- "yes" --> UP{"above the hard band?"}
  UP -- "yes" --> LG["last good price<br/>(window record or stored),<br/>else the cap. Never None."]
  UP -- "no" --> CAP{"above the cap?"}
  CAP -- "yes" --> CL["clamp to ref × (1 + cap)"]
  CAP -- "no" --> PASS["pass unchanged"]
  LG --> NC["NAV cross-check on a fall"]
  CL --> NC
  PASS --> NC
  NC --> OUT["answer, source timestamp unchanged"]
```

| Rule | What it means |
|---|---|
| **Cap** | A price above `ref × (1 + cap)` is clamped to it. Every returned price is at most the cap. |
| **Upper limit (hard band)** | A price far above the reference is not trusted at all. The adapter answers the last good price (a recent in-band record from the source, or one the keeper stored), else the cap. Holding a pump above the band cannot halt liquidations. |
| **Falls pass at once** | A falling price is never capped or held back, so a real drop liquidates on time. Under a lower line the adapter emits `price_below_band` for the monitor. |
| **NAV cross-check** | With a second NAV feed configured, a sharp one-record fall is held at a line near the NAV until the source repeats it for the confirmation period. A broken, stale or hostile NAV feed can never make the answer worse than without it. |
| **Fixed debt asset** | USDC is quoted at its reference price without reading any feed, which is what makes `B_max` exact. A monitor alerts if the source's USDC price leaves $0.99–$1.01. |
| **Standby** | When the source is silent, a bounded standby answer comes from the stored last good price and a fresh NAV, never above either. |
| **Timestamps** | The source timestamp is returned unchanged, so Blend's own 24-hour staleness check still applies. |
| **No config, no price** | An asset the adapter does not know about returns `None`. |

Governance of the adapter is deliberately slow for anything that matters:

- the admin is an **M-of-N multisig** and is the trust root (it sets the reference price);
- an asset's config, the source oracle, the guardian and the NAV oracle change only after a **7-day queue** that anyone can apply afterward and the guardian or admin can cancel;
- the reference price moves **down at once** (to follow a real fall, never below the live market) and **up by a bounded step per interval**;
- the **guardian** can stop new borrowing, revoke the reference-price key, and cancel queued changes, but **cannot cancel its own replacement**;
- admin transfer takes two steps, and there is **no upgrade function**.

Every one of these rules has a numbered design decision with its reasoning and cost: [`docs/decisions`](docs/decisions/README.md) (D1 to D19).

## Off-chain tools

| Package | What it does | Entry point |
|---|---|---|
| [`packages/analyzer`](packages/analyzer) | Risk card JSON for one token: issuer powers and the keys each needs, SAC admin, `stellar.toml` (SEP-1), holders, SDEX and AMM depth (classic, Soroswap, Aquarius), volume and volatility, the oracle price, four red lines and a verdict. Read-only on both networks. | `pnpm run analyze` |
| [`packages/risk-engine`](packages/risk-engine) | Blend and adapter parameters with reasons. Computes the cost of pushing the price on every venue and enforces `cost ≥ k × gain`. Also grades existing pools. | `pnpm run recommend`, `pnpm scan-pool` |
| [`packages/simulator`](packages/simulator) | 23 scenarios through a TypeScript copy of the adapter, with and without it. | `pnpm simulate` |
| [`scripts/testnet`](scripts/testnet) | End-to-end deployment, keeper, monitor, status check, NAV watcher. | `pnpm setup:pool`, `pnpm keeper`, `pnpm monitor` |

### Analyze a token

```sh
cd packages/analyzer
pnpm run analyze --network mainnet \
  --asset USTRY:GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC \
  --asset-class tokenized_treasury --out ustry.json
```

Planned-setup flags (`--uses-adapter`, `--liquidator-auth-planned`, `--contract-reviewed`, `--reference-nav`) decide the red lines that depend on how the pool will be set up. An undeclared one leaves the verdict at `NEEDS_INPUT`. Example output: [`ustry-mainnet.json`](packages/analyzer/examples/ustry-mainnet.json).

### Get parameters

```sh
cd packages/risk-engine
pnpm run recommend --card ../analyzer/examples/ustry-mainnet.json \
  --liquidation-days 1 --pool-size-usd 1000000 --uses-adapter true \
  --reference-nav 1.08 --backstop-usd 62500 --out report.json
```

The core formulas, with every coefficient in the config file:

```
c_factor   = 1 − (h_vol + h_liq + h_iss)        capped so pushing to the cap never pays
h_vol      = z × σ_daily × √T                    95% upper bound of σ, fat-tail z
h_liq      = slippage selling the position into the order book / AMMs
h_iss      = issuer freeze / clawback surcharge
supply_cap = the smallest of: what the market absorbs, what the pool can lend against,
             the manipulation rule (cost ≥ k × gain), and the backstop (jump risk)
```

If the issuer can freeze or claw back tokens, the recommendation requires a backstop figure and sizes `supply_cap` so the backstop can cover a permanent freeze at `B_max`. A triggered red line returns `NOT_ELIGIBLE` and **no parameters at all**.

### Scan an existing pool

```sh
pnpm scan-pool --network mainnet --pool YieldBloxV2 --pool FixedV2 --out scan.json
```

A read-only A–F grade for Blend v2 pools already on chain (oracle prices and age, what a k× pump could borrow and what it costs, supply caps, the pool's stored backstop). The worst finding sets the grade; exit code 1 for D or F. A weekly table of known mainnet pools is generated by `pnpm pool-table`.

### Stress-test

```sh
pnpm simulate -- --out report.json
```

The 23 scenarios fall into four groups: **attacks** (pumps, held pumps, downward pushes, stolen reference-price key, the YieldBlox replay), **market moves** (falls, liquidity cuts, cascades, interest, Blend's auction mechanics), **issuer risk** (freeze, backstop value) and **operations** (silent, late or wrong feeds). Each result is labelled by a documented rule as *Protected*, *Same by design* (a real fall passes through on purpose) or *Known limit*.

Parity is tested, not assumed: a contract test pushes thousands of price checks, `lastprice` calls and config validations through the real contract and writes them to [`adapter-vectors.json`](packages/simulator/test/fixtures/adapter-vectors.json). The Rust test fails if that file is stale and the TypeScript test replays every vector.

## The workbench (web app)

```sh
corepack pnpm --filter @aegisfi/web dev      # http://127.0.0.1:3000  (loopback only)
```

Open **`/workbench`**. It is a single app with two tabs:

- **Set up a guarded pool**: four steps (token and risk card, parameters, stress test, deploy) with a live summary of your setup. Every recommended parameter shows its reason; you can change any value and it is re-checked with the same limits the contracts enforce.
- **Scan pools**: grades for the known mainnet Blend v2 pools, with a detailed scan for any pool address.

Useful to know:

- **One-click demo.** *Run the YieldBlox demo* loads a saved USTRY card, fills steps 1 to 3 and puts the YieldBlox comparison first. It never signs anything, and it stops before the deploy step.
- **Shareable state.** The token, asset class, active step and edited parameters live in the URL and in local storage. A link rebuilds the same setup. No wallet address or secret ever enters the URL.
- **Offline fallback.** If Horizon or Soroban RPC cannot be reached, a committed mainnet card and scan stand in, and the app says so.
- **Report.** After the stress test, download a JSON or printable HTML report: the risk card, each recommended parameter with its reason, your changes, `B_max`, the stress results, the date and the data sources.
- **Plain wording.** Internal terms such as decision numbers and contract error names are shown in plain words, with the technical term in a tooltip on hover and keyboard focus.
- **Wallet.** Signing is done in [Freighter](https://www.freighter.app). The server prepares transactions and holds no user keys; relay and the local test signer only accept transactions the server itself prepared.

The interface is English. A language switch (EN/TR) covers the landing page.

## Operating a guarded pool

| Tool | Command | Purpose |
|---|---|---|
| **Keeper** | `pnpm keeper` | Calls `poke(asset)` so the adapter's stored last good price stays fresh. A pump held above the band past the confirmation window is then answered with an honest price instead of the cap. `--once`, `--dry-run`, `--interval`. The key only pays fees. |
| **Monitor** | `pnpm monitor` | Polls every 60 s, reads every adapter event and alerts on new findings, `None` streaks, sustained deviation from the reference price, price above or below the band, parameter changes, queued pool-admin changes, thin markets and USDC peg drift. Output: stdout, JSONL, optional Slack or Discord webhook. |
| **Status** | `pnpm status` | One-shot health check of the adapter and pool; exit 1 on an alert. |
| **NAV watcher** | `pnpm nav-watch` | Read-only comparison of the DEX-derived price with an independent NAV feed on mainnet. |

### Testnet feeder (keeps the demo pool's price fresh)

The testnet deployment reads a **mock** oracle that nobody feeds. After `max_age_secs` (900 s) the adapter answers `None` and Blend aborts every action on that asset; the workbench then shows *Testnet mock feed paused*. Three layers keep the price fresh. They share one piece of code (`scripts/testnet/src/feed.ts`) and one key (`FEEDER_SECRET`), and none of them depends on the others:

1. **GitHub schedule.** The `testnet-feeder` workflow (`.github/workflows/testnet-feeder.yml`, every 5 minutes) runs `scripts/testnet/src/feeder.ts`. Best effort: GitHub may start runs late or drop them.
2. **Optional outside cron.** Any cron service can start the same workflow through the API (see *Backup trigger* below).
3. **The site feeds on need.** When the workbench reads the adapter status and the mock price is older than half of `max_age_secs` (450 s), the web server writes a fresh price and pokes the adapter, then answers with the new state. The price is always the adapter's own `ref_price`; nothing in a request can change it. It runs at most once per 2 minutes per server process, concurrent visitors share one attempt, and a record younger than 450 s is never rewritten, so the number of transactions stays small however many people visit. If the write fails the page does not break: it shows the *mock feed paused* message. This layer is on only where `FEEDER_SECRET` is set (see *Vercel* below).

Each run writes a price close to the adapter's reference price to the mock source and NAV oracles (and a 1.00 peg quote for USDC) and pokes the adapter.

One-time setup (testnet only; nothing here is a real key):

1. Create the feeder key and hand it the two mock oracles' admin role. The key is generated into your git-ignored `.env` as `FEEDER_SECRET` (never printed) and has **no** role on the adapter, the pool-guard or the pool:
   ```sh
   pnpm transfer-mock-admin --dry-run     # plan only
   pnpm transfer-mock-admin               # set_admin by ADMIN_SECRET, accept_admin by the feeder
   ```
2. Add the secret to GitHub: *Settings → Secrets and variables → Actions → New repository secret*, name **`TESTNET_FEEDER_SECRET`**, value = `FEEDER_SECRET` from `.env` (or `gh secret set TESTNET_FEEDER_SECRET < <file with the key>`).
3. *Actions → testnet-feeder → Run workflow* once to check it. Locally: `pnpm feeder --dry-run`.

**Vercel (the site's own feeding).** In the Vercel project, *Settings → Environment Variables*, add one variable for Production:

| Name | Value |
|---|---|
| `FEEDER_SECRET` | the `S...` key from your `.env` (the same value as the GitHub secret) |

That is the only secret the live site needs. The key is a **testnet** key that is the admin of the two mock oracles and nothing else, so even a leak can only write prices to the mock oracles (which the adapter caps and bounds anyway); it holds no role on the adapter, the pool guard or the pool, and no funds worth taking. At the first feed the server reads the mocks' `admin()` and the adapter's `admin()`/`guardian()` and compares them with the key: if the key is not the mocks' admin, or also holds an adapter role, feeding turns itself off and the reason goes to the server log (`[feed] feeding is off: ...`). `ADMIN_SECRET`, `WHALE_SECRET`, `RWA_ISSUER_SECRET` and every other key must **not** be set on the live site; the server never uses them in production.

After the transfer, `pnpm keeper --mock-feed` (signed by `ADMIN_SECRET`) no longer works; the feeder replaces it. GitHub may delay scheduled runs and disables them after 60 days without repository activity.

**Backup trigger (an outside cron).** GitHub's `schedule` is best effort: runs can start many minutes late or be dropped, and a new workflow can wait a long time for its first run. A free external cron service (cron-job.org, an uptime monitor, any server) can fire the same workflow through the API every 5 minutes:

```
POST https://api.github.com/repos/<owner>/<repo>/actions/workflows/testnet-feeder.yml/dispatches
Authorization: Bearer <token>
Accept: application/vnd.github+json
X-GitHub-Api-Version: 2022-11-28
Content-Type: application/json

{"ref":"main"}
```

Success is `204 No Content`. As a command: `curl -X POST -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github+json" -d '{"ref":"main"}' https://api.github.com/repos/<owner>/<repo>/actions/workflows/testnet-feeder.yml/dispatches`.

Create the token with the least power: *GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token*. **Repository access: Only select repositories → this repository.** **Repository permissions: Actions → Read and write** (nothing else; Metadata read-only is added automatically). Set the shortest expiry you can live with and keep the token only in the cron service. The workflow's `concurrency` group keeps overlapping runs from stacking, so the schedule and the outside trigger can run together.

Runbooks for source outages, a USDC de-peg, a sudden drop and a NAV feed failure are in [GOVERNANCE.md](GOVERNANCE.md).

## Security model

**What an attacker with a pump can and cannot do**

| Attack | Result |
|---|---|
| Push the source price up (any size) | Capped; borrowing stays within `B_max` |
| Hold the price just under the upper limit | Answered with the cap; fair-price falls below it are not liquidated until the source returns (a [known limit](#known-limitations)) |
| Hold a pump above the limit to stop liquidations | The last good price answers; liquidations continue |
| Steal the reference-price key | Moves are bounded per interval; it can only cut the price to the live source; the fixed USDC price cannot move at all |
| Steal the guardian key | Can stop new borrowing and cancel queued changes, nothing else |
| Corrupt or silence the NAV feed | The answer is never worse than without the feed |
| Admin tries to raise `c_factor` or the supply cap | Waits behind Blend's 7-day lock and the pool guard's own 7-day limit queue; the guardian can cancel |

**Built in**

- Checked arithmetic in the contracts; a negative test for every attack class.
- Every governance action requires authorization and emits an event the monitor reads.
- Server hardening for the web app: loopback-only listener, Host allow-list, same-origin JSON-only POSTs, rate limits, request timeouts, redaction of secrets in errors.
- Secret keys exist only in the git-ignored `.env`; nothing secret is committed or sent to the browser.

The full list of trust assumptions, attacks, mitigations and invariants, with commands to reproduce each, is in [`docs/security/THREAT-MODEL.md`](docs/security/THREAT-MODEL.md). Preparation for an external audit is in [`docs/security/AUDIT.md`](docs/security/AUDIT.md).

## Built with Stellar

| Tool | Where and how AegisFi uses it |
|---|---|
| **Soroban** | The two contracts, `contracts/aegis-adapter` (oracle adapter) and `contracts/pool-guard` (the pool's admin), plus the testnet `mock-oracle`, are Rust Soroban contracts (soroban-sdk 30, protocol 30), built with the Stellar CLI. |
| **Stellar Asset Contract (SAC)** | Blend asks the oracle for `Asset::Stellar(<SAC address>)`, so every adapter config is keyed by a token's SAC. The analyzer reads the SAC admin, which decides who can freeze or claw back contract balances. |
| **SEP-1** (`stellar.toml`) | The analyzer reads the issuer's `stellar.toml` (found through the issuer account's home domain) for the token's declared class and issuer details, and uses it in the risk card; a missing file is reported, not skipped silently. |
| **SEP-40** | The adapter implements the SEP-40 oracle interface toward Blend (`decimals`, `lastprice`, ...) and reads its own source through the same interface, so Reflector (mainnet) or a mock (testnet) can sit behind it. |
| **Horizon** | Off-chain analysis on mainnet and testnet: issuer flags, holders, order books, AMM pools and trades (`packages/analyzer`), and the workbench's service-health check. |
| **Soroban RPC** | Contract reads by simulation (adapter state, prices, pool status), transaction preparation and submission in `scripts/testnet`, the keeper, monitor and feeder, and the web app's live adapter status. |
| **Freighter** | The only signer in the workbench: every deploy and guard transaction is built server-side, re-read in the page, and signed in the user's Freighter wallet. A user without it can still inspect the last deployment. |
| **Reflector** | The mainnet price source the analyzer quotes for a token, and the feed YieldBlox read. The adapter is designed to sit in front of Reflector Pulse; the testnet pool uses a mock because Reflector's testnet feeds do not price the pool's assets ([`docs/INTERFACES.md` §33](docs/INTERFACES.md#33-reflector-on-testnet-checked-2026-12-17)). |
| **Blend v2** | The lending protocol AegisFi protects: the pool is an unmodified Blend v2 pool whose oracle is the adapter and whose admin is the pool-guard. The risk engine recommends its reserve parameters (`c_factor`, `l_factor`, caps) and scans existing pools. |
| **Friendbot** | Funds the testnet accounts (deployer, guardian, feeder, a visitor's wallet in the setup flow). |
| **stellar.expert** | Every address in the workbench, the proof page and this README links to its testnet explorer page. |

## Deployed addresses (testnet)

<!-- deployment:start (generated by scripts/docs/sync-addresses.ts from artifacts/deployment.json) -->
Current deployment (testnet, wasm hashes read 2026-12-15): D19 (adapter, pool-guard and guarded pool redeployed 2026-12-15 with the contracts-hardening round).

| Contract | Address |
|---|---|
| Guarded Blend v2 pool | [`CBBKQF7BAW2PY62QL7TBLZWHHSVFHDHZ5TXCGGF3IJCWM65WYH67G4VB`](https://stellar.expert/explorer/testnet/contract/CBBKQF7BAW2PY62QL7TBLZWHHSVFHDHZ5TXCGGF3IJCWM65WYH67G4VB) |
| aegis-adapter | [`CAHSYYFJWV2T6NC4W3MVO4ANG7ACMUYFTFXRZPPLDJ2FYCMHOAYS5QI2`](https://stellar.expert/explorer/testnet/contract/CAHSYYFJWV2T6NC4W3MVO4ANG7ACMUYFTFXRZPPLDJ2FYCMHOAYS5QI2) |
| pool-guard (the pool's admin) | [`CAXH75MEJSFROU5LMP5NXUIZLCVNGOH7RKTTWQWIYOKNZTLJAGYDEQAT`](https://stellar.expert/explorer/testnet/contract/CAXH75MEJSFROU5LMP5NXUIZLCVNGOH7RKTTWQWIYOKNZTLJAGYDEQAT) |
| mock source oracle | [`CBA6NI3IHTDTNHVONC4K5K45SCGUZX5JL3F7FW6YMJ5HAHJXYV4GN55P`](https://stellar.expert/explorer/testnet/contract/CBA6NI3IHTDTNHVONC4K5K45SCGUZX5JL3F7FW6YMJ5HAHJXYV4GN55P) |
| mock NAV oracle | [`CCVFV2TIUPNUI46HSMRNND6MHZ5T7ETT7TIENRQFAG7DEDR2SQ5HM7W2`](https://stellar.expert/explorer/testnet/contract/CCVFV2TIUPNUI46HSMRNND6MHZ5T7ETT7TIENRQFAG7DEDR2SQ5HM7W2) |
| Adapter admin (2-of-3 multisig) | [`GCL2ZX4IDJ4OTZOD6R63MM4QAJXOU2EE6DCMHLZNXM5Q2AH2AK7WPGAY`](https://stellar.expert/explorer/testnet/account/GCL2ZX4IDJ4OTZOD6R63MM4QAJXOU2EE6DCMHLZNXM5Q2AH2AK7WPGAY) |
| Guardian | [`GBXB5ODYGC5Y25UAJASI6HP7DBFQMVTGAUAPSKVUXDQSNSOTRXTRBE6Y`](https://stellar.expert/explorer/testnet/account/GBXB5ODYGC5Y25UAJASI6HP7DBFQMVTGAUAPSKVUXDQSNSOTRXTRBE6Y) |
<!-- deployment:end -->

The Blend v2 stack (backstop, factory, comet pool, emitter) is deployed from blend-utils' wasm; its hashes are checked by the setup script. Earlier deployments (the D15, D16 and D17 pools) remain on chain; the Blend stack and mock tokens were redeployed with the pool. Details and wasm hashes: [`docs/INTERFACES.md`](docs/INTERFACES.md) §25.4 and §28.4. The same list, with each contract's wasm hash read from chain, is in [`artifacts/deployment.json`](artifacts/deployment.json); [`docs/README.md`](docs/README.md#check-what-is-deployed) shows how to check one.

### Contract creation transactions

Each contract below was created by the transaction linked here, so its deployment can be checked independently of this README (the hashes come from `artifacts/deployment.json`).

| Contract | Creation transaction |
|---|---|
| Guarded Blend v2 pool | [`a40a5c…b393`](https://stellar.expert/explorer/testnet/tx/a40a5c792dc173e25d207744194eca288b487c156ec5849e3311993195c6b393) |
| aegis-adapter | [`f1cc71…e15a`](https://stellar.expert/explorer/testnet/tx/f1cc7121909ba00279e4be8b82e8abf6299362dc8f5fe30a8f2fe759e1e8e15a) |
| pool-guard | [`958d48…88ef`](https://stellar.expert/explorer/testnet/tx/958d48135eadeccc3fbfbeba94031a5cfc3766d08c65f82519712e998fea88ef) |
| mock source oracle | [`b3d563…bead`](https://stellar.expert/explorer/testnet/tx/b3d56370cd7f4908aac311275320fad8f2d6cdb5c325e184a5834d18a9e9bead) |
| mock NAV oracle | [`25c06d…c865`](https://stellar.expert/explorer/testnet/tx/25c06d147ccb8e9bb613d74599e6e359cea72233f7a4778d675aae26287bc865) |

## Quick start

**Prerequisites**

| Tool | Version | Notes |
|---|---|---|
| Node.js | ≥ 24 | |
| pnpm | 12.26.0 | `corepack enable` (admin shell) or `npm i -g pnpm@12.26.0` |
| Rust | 1.100.1 | pinned in `rust-toolchain.toml`; rustup installs it on first use |
| wasm target | `wasm32v1-none` | installed via `rust-toolchain.toml` |
| Stellar CLI | 30.0.1 | matches testnet protocol 30 |

Windows without the Visual Studio C++ Build Tools: install rustup with the GNU host (`rustup-init.exe --default-host x86_64-pc-windows-gnu`).

**Install, build, test**

```sh
pnpm install                   # TypeScript dependencies
pnpm typecheck                 # tsc --noEmit in every package
pnpm test                      # TypeScript tests (vitest)
stellar contract build         # contract wasm into target/wasm32v1-none/release
cargo test --workspace         # contract tests (needs the wasm build first)
```

The adapter's tests load `mock_oracle.wasm`, so build the contracts before `cargo test` (`pnpm test:contracts` does both).

**Run the workbench**

```sh
corepack pnpm --filter @aegisfi/web dev      # http://127.0.0.1:3000
```

Everything up to the stress test works without a wallet or any keys. Open `/workbench` and press *Run the YieldBlox demo*.

**Deploy your own guarded pool on testnet**

```sh
cp .env.example .env                                   # testnet keys stay in .env (git-ignored)
stellar contract build
node scripts/testnet/src/deploy-oracles.ts             # mock oracle + adapter
node --conditions=aegisfi-source scripts/testnet/src/setup-pool.ts   # or: pnpm setup:pool
```

The setup script builds the pool in logged, verified steps: a mock RWA with the same issuer flags as the real token, adapter configuration, a Blend v2 stack with the adapter as oracle, the risk engine's reserve parameters, backstop funding, activation, authorizing the pool and a demo liquidator on the token, a demo borrow, and handing the pool's admin to the guard. Details: [`scripts/testnet/README.md`](scripts/testnet/README.md). `deploy-oracles.ts`, `multisig-admin.ts` and `setup-pool.ts` accept `--dry-run` (plan only, nothing sent or written) and resume after a failure. A 15-minute walkthrough: [`docs/project/DEMO.md`](docs/project/DEMO.md).

## Testing

```sh
cargo test --workspace         # adapter, mock oracle, pool guard
pnpm test                      # analyzer, risk engine, simulator, web, testnet scripts
pnpm proof                     # runs the tests behind each public claim
```

| Layer | What it checks |
|---|---|
| **Contract tests** | Every rule above, governance queues and expiry, admin handover, guardian limits, the NAV cross-check, standby, and property tests that the answer always stays between the NAV line and the cap |
| **Parity** | The simulator's adapter copy matches the contract on every generated vector |
| **Analyzer, risk engine** | Offline fixtures and fakes; no test needs the network |
| **Web** | URL state, offline fallback, the demo stopping before the deploy step, report content, stress summary labels, server hardening |
| **Browser end-to-end** | A real Chrome run through the whole workbench using a stand-in that speaks the Freighter wallet protocol ([`apps/web/e2e`](apps/web/e2e)) |
| **Public claims** | `scripts/proof/claims.json` binds each statement on the site to named tests; `pnpm proof` runs only those and writes `apps/web/data/proof.json`. Badges and the `/proof` page come from that file, never from typed text. |

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs four jobs in parallel: `contracts` (wasm build, rustfmt, clippy, contract tests, `pnpm proof --check`), `quality` (lint, `pnpm docs:check`), `typescript` (build, typecheck, tests, accessibility) and `security` (`pnpm audit`, `cargo deny` advisories, gitleaks). Dependabot proposes weekly updates. Mutation testing of the adapter runs weekly in its own workflow ([`mutants.yml`](.github/workflows/mutants.yml)), because it takes hours. It needs no secrets and writes nothing to a network.

## Repository layout

```
contracts/aegis-adapter     Soroban oracle adapter (SEP-40)
contracts/mock-oracle       Testnet SEP-40 oracle with admin-set prices
contracts/pool-guard        The Blend pool's admin: guardian brake, reserve limits
packages/analyzer           Token and issuer analysis, order book and AMM depth
packages/risk-engine        Parameter recommendations, manipulation cost, pool grades
packages/simulator          Stress tests using the adapter's exact logic
apps/web                    Next.js workbench with Freighter signing
scripts/testnet             Deployment, keeper, monitor, status, NAV watcher
scripts/proof               Binds public claims to the tests behind them
docs/                       INTERFACES.md, decisions/, architecture/, security/, operations/, project/ (index: docs/README.md)
artifacts/                  Public deployment record: contract ids and wasm hashes
```

pnpm workspaces for TypeScript, a Cargo workspace for the contracts. TypeScript runs directly from source through a `aegisfi-source` package condition during development and tests.

## Documentation map

| Read this | For |
|---|---|
| [`docs/README.md`](docs/README.md) | An index by reader (curator, reviewer, developer, operator) and by topic |
| [`docs/project/DEMO.md`](docs/project/DEMO.md) | A 15-minute walkthrough: offline, read-only against testnet, or your own pool |
| [`docs/INTERFACES.md`](docs/INTERFACES.md) | What Blend v2, SEP-40, Reflector and Horizon actually do, verified from source with line references. **Start here.** |
| [`docs/decisions`](docs/decisions/README.md) | D1 to D19: what each rule does, why, and what it costs |
| [`docs/security/THREAT-MODEL.md`](docs/security/THREAT-MODEL.md) | The claim, trust assumptions, attacks, mitigations, invariants |
| [`GOVERNANCE.md`](GOVERNANCE.md) | Roles, delays, procedures, key compromise, runbooks |
| [`docs/architecture/METHODOLOGY.md`](docs/architecture/METHODOLOGY.md) | How the A–F pool grade is computed |
| [`docs/project/PILOT.md`](docs/project/PILOT.md) | A draft testnet pilot with an issuer and a pool curator |
| [`docs/architecture/PRECEPT.md`](docs/architecture/PRECEPT.md) | Compatibility notes for oracle consumers that need a 7-decimal feed |
| [`docs/security/AUDIT.md`](docs/security/AUDIT.md) | Audit preparation |
| [`docs/project/SCF.md`](docs/project/SCF.md) | Draft SCF Build application (owner fields marked) |

## Status and roadmap

| Area | Status |
|---|---|
| Analyzer, risk engine, simulator | Done |
| Oracle adapter, mock oracle, pool guard | Done (testnet) |
| End-to-end testnet pool deployment | Done |
| Web workbench with wallet signing | Done |
| Monitoring, keeper, runbooks | Done |
| Internal reviews (several rounds) | Done |
| **Independent security audit** | ⬜ Required before any mainnet use |
| Separately owned multisig signers and a production guardian setup | ⬜ Required before mainnet |
| Second price source behind the same interface (beyond the NAV cross-check) | ⬜ Out of scope for this version |
| TWAP pricing | ⬜ Out of scope for this version |
| Mainnet deployment | ⬜ Not started |

## Known limitations

- **Testnet only, unaudited.** See the warning at the top.
- **A price pushed down can liquidate.** Falls pass at once so a real fall liquidates on time; one cheap pushed-down record can therefore liquidate borrowers with thin margins. The risk engine measures this per token (`DOWNWARD_BOUND` or `DOWNWARD_UNBOUNDED`), the monitor alerts on it, and the NAV cross-check narrows it, but nothing blocks it. A true downward guarantee needs a price input independent of the market.
- **Just under the upper limit, the cap answers.** A source held just below the hard band is answered with the ceiling, so a borrower whose fair price fell far below it is not liquidated until the source comes back.
- **The `B_max` bound has assumptions.** USDC must hold its peg (the pool does not see a de-peg; the monitor only alerts), and the pool admin must not raise `c_factor` or the supply cap. The pool guard limits the latter with its own 7-day queue.
- **No price, no pool.** A silent, stale or non-positive source price makes the adapter return `None` (after the bounded standby, if enabled), and Blend then reverts every action that prices that asset, liquidations included. The runbook is to stop new borrowing first.
- **The issuer can freeze or claw back.** The adapter prices a token; it cannot unfreeze one. The backstop pays, which is why its size is an input to `supply_cap`.
- **A late NAV feed delays a real fall** by the confirmation period when the NAV cross-check is on.
- **The admin multisig is the trust root.** It sets the reference price. On testnet its keys are held by one operator; a real deployment needs separately owned signers.
- **The keeper is required.** Without it, a pump held longer than the confirmation window is answered with the cap rather than an honest price.
- **No upgrade function.** A contract change means a new adapter and, because a Blend pool's oracle cannot be changed, a new pool.
- **Mock tokens on testnet.** The shared testnet Blend setup uses assets issued with Blend's own keys, so the guarded testnet pool runs its own Blend v2 stack and a mock RWA.

## Contributors

- [Emir Musa Karaduman](https://github.com/emirmusakaraduman)

## License

Released under the [MIT License](LICENSE). The software is provided as is, without warranty. It is unaudited and intended for testnet use only.

---

<div align="center">

*AegisFi was built for the Build Your Bridge Hackathon 2026. It is an experimental research prototype. Nothing here is financial advice.*

</div>
