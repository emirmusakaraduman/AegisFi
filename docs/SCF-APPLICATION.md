# Stellar Community Fund application: draft

A draft to adapt to the current round's form. **Nothing has been submitted.**
The SCF's categories, award sizes and rules change between rounds: read the
official handbook and the open round's page first, then map the sections below
onto its questions. Anything in `<angle brackets>` is for the applicant to
fill; this file does not invent a team, a budget or a date.

Facts below come from the repository and can be re-checked with `pnpm proof`,
`pnpm test`, `cargo test --workspace` and `docs/VALIDATION.md`.

## 1. One paragraph

AegisFi is an open-source safety layer that lets tokenized real-world assets
be used as collateral in Blend v2 pools on Stellar. On 22 February 2026 a
manipulated Reflector price let an attacker borrow about $1.0 million USDC
against 13,003 USTRY in the YieldBlox pool (about $10–11 million in losses
across the pool); Blend had no bug, the pool's oracle configuration was the
problem. AegisFi puts two Soroban contracts where Blend already allows it, the
pool's oracle and the pool's admin, so the debt drawn against a token is
bounded by `supply_cap × price cap × c_factor` whatever the price feed says.

## 2. Category and fit

Infrastructure / security for a financial protocol on Soroban: it protects
lending, the part of the ecosystem where RWA supply (e.g. Etherfuse
Stablebonds) cannot currently be used safely. It does not replace Blend or
Reflector; it needs both.

## 3. What exists (traction)

| Claim | Evidence |
| --- | --- |
| Two contracts on testnet, no upgrade function, no pause switch | `artifacts/deployment.json`; `docs/decisions/` D1–D19 |
| Bound holds against a manipulated price, in the **real Blend v2 pool wasm** | `contracts/aegis-adapter/src/test/blend_pool.rs`: 13,003 USTRY borrow about 1,000,000 USDC raw, never above 11,141 USDC with the adapter |
| Tests behind every public claim | the site's `/proof` page (`scripts/proof/claims.json`, generated in CI) |
| 129 adapter tests plus about 12,700 parity vectors tying the TypeScript simulator to the Rust code | `docs/INTERFACES.md` §18 |
| Parameters checked on 396 days of real USTRY/USDC history | `docs/VALIDATION.md` §2 |
| 23 stress scenarios plus 9 extended ones (flash push, USDC de-peg, sensitivity, …) | `packages/simulator` |
| Read-only A–F grade for existing mainnet Blend v2 pools | `pnpm scan-pool`, `docs/METHODOLOGY.md` |
| Operations: monitor, keeper with heartbeat, PagerDuty/Telegram, runbook | `docs/RUNBOOK.md`, `GOVERNANCE.md` |
| Reproducible wasm and a release workflow | `docs/REPRODUCIBLE-BUILD.md` |
| MIT licence | `LICENSE` |

State it as it is: **testnet only, unaudited, one operator.**

## 4. Honest limits (put these in the application)

- A pool's oracle cannot be changed, so AegisFi protects **new** pools, not
  existing ones.
- It bounds an upward push and slows an unconfirmed fall; it cannot make a thin
  market deep, and a long correlated crash is covered only by `c_factor`.
- USDC is held at a fixed price (an accepted, measured risk: `usdc-depeg`).
- The admin multisig is the root of trust; today one operator holds the keys.
- The calibration data contains no stress event (`docs/VALIDATION.md` §2).

## 5. Roadmap and deliverables

Each deliverable is checkable by a third party; tranches follow the
deliverables, not the calendar. Sizes and dates are the applicant's.

| # | Deliverable | Done when | Tranche |
| --- | --- | --- | --- |
| 1 | Testnet pilot with one real issuer or curator (`docs/PILOT.md`) | written report: what held, what did not; parameters accepted or changed with reasons | `<amount>` |
| 2 | Contracts frozen, independent audit through the Audit Bank | published report; every finding fixed and re-reviewed (`docs/AUDIT.md`) | `<amount>` |
| 3 | Public bug bounty (`docs/BOUNTY.md`) funded and live | policy published; funds escrowed or committed | `<amount>` |
| 4 | Mainnet readiness package (`docs/MAINNET.md` §3) | all six gates met; signer set published | `<amount>` |
| 5 | First mainnet pool at a low supply cap, raised through the timelock | pool live; monitor and keeper run under paging | `<amount>` |

Mainnet is the last deliverable and depends on 2–4 being finished; the project
does not promise it earlier.

## 6. Budget

Fill from real quotes; the categories are what the work needs.

| Category | Notes | Amount |
| --- | --- | --- |
| Audit | the Audit Bank covers it for funded projects; budget only any cost share its rules require | `<…>` |
| Bounty pool | sized against the bound, not TVL (`docs/BOUNTY.md` §4) | `<…>` |
| Engineering time | contracts, risk engine, web, operations | `<…>` |
| Infrastructure | RPC, a host for keeper and monitor, paging, domain | `<…>` |
| Legal | issuer freeze/clawback terms (`docs/PILOT.md` §6); entity | `<…>` |
| Pilot support | partner integration, drills | `<…>` |

How the project pays for itself afterwards: `docs/REVENUE.md`.

## 7. Team

`<names, roles, links, relevant work>`. The repository history shows what has
been built and by whom.

## 8. Risks and how they are handled

| Risk | Handling |
| --- | --- |
| A bug in the adapter | audit, mutation testing in CI, parity vectors, bounty, low initial caps |
| No issuer or curator adopts it | the pilot is deliverable 1; outreach drafts exist (`docs/outreach/`), none sent |
| Admin key compromise | 7-day queue, separate guardian that can only cancel and pause, published signer set (`docs/MAINNET.md`) |
| The source oracle fails | D15, D19 and the runbook (`GOVERNANCE.md` §3.6); it never stays silent, the loss is capped |
| Calibration is wrong in a crisis | conservative defaults, stress scenarios, caps raised only through the timelock |

## 9. Links to attach

Repository, the site's `/proof` page, `docs/VALIDATION.md`, `docs/AUDIT.md`,
`docs/THREAT-MODEL.md`, a 15-minute walkthrough (`docs/DEMO.md`), the YieldBlox
replay (`docs/PITCH.md`).
