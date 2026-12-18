# SCF Build application: draft

A draft for an SCF Build Award application. **Nothing has been submitted.**
Every `[OWNER: ...]` marker is a fact only the project owner can supply (team,
budget, legal status); none was invented. Rules were read on 2026-12-15 from the
[submission criteria](https://stellar.gitbook.io/scf-handbook/scf-awards/build-award/submission-criteria)
and the [budget and deliverable guidelines](https://stellar.gitbook.io/scf-handbook/scf-awards/scf-build/budget-and-deliverable-guidelines).
They change between rounds: re-read both and the live form before submitting.
Round dates were not confirmed; check communityfund.stellar.org.

## 1. One paragraph

AegisFi is a security layer for using tokenized real-world assets as collateral
in Blend v2 pools on Stellar. On 22 February 2026 a Blend pool lost about
$10-11 M when one price read of a thinly traded RWA (USTRY) was pushed up and
1,000,196.70 USDC was borrowed against it. Blend had no bug; the pool's
configuration did. AegisFi bounds that class of loss: an oracle adapter and a
pool-admin guard (Soroban), plus an analyzer, a risk engine, a stress simulator
and a web workbench that propose parameters and never deploy without the user's
wallet signature. The bound is
`supply_cap × price ceiling × c_factor` (exact form in `docs/security/THREAT-MODEL.md`).

## 2. Where the project stands (what this award does not pay for)

SCF does not fund past work, so this is stated as a baseline, not a request.

| Done and verifiable today | Evidence |
| --- | --- |
| Adapter, pool guard, mock oracle on testnet | `artifacts/deployment.json`; wasm hashes checked in CI against `artifacts/wasm-hashes.json` |
| Analyzer, risk engine, simulator, workbench | `pnpm test`; web app with Freighter signing |
| 23 claims checked by tests, 23 stress scenarios, YieldBlox replayed | `/proof` page, `scripts/proof/claims.json` |
| Threat model and monitoring | `docs/security/THREAT-MODEL.md`, `docs/operations/RUNBOOK.md`, `pnpm monitor`, `pnpm keeper`, `pnpm status` |
| 19 design decisions with their costs | `docs/decisions/` |
| Open source, MIT | `LICENSE` |

Not done: independent audit, a real pilot with an issuer and a curator, separately
owned signers, anything on mainnet. Traction is **none yet**: no partner has
agreed to a pilot (`docs/project/outreach/` holds unsent drafts). The application should
say so; the criteria ask for a validated need, so section 6 is the weakest part
and needs the owner's input.

## 3. Fit with the criteria

| Criterion | Answer |
| --- | --- |
| Stellar use case | The contracts are Soroban and sit between Blend v2 and a SEP-40 price source (Reflector Pulse); issuer powers read from Stellar assets (AUTH flags, clawback, SAC admin) |
| Architecture complete | `docs/INTERFACES.md`, `docs/decisions/D1-D19` |
| Open source plan for contracts | Already public under MIT |
| Differentiation | Not another oracle: a cap, last-good fallback and a pool admin that cannot raise limits quickly; Blend's own docs do not bound a custom oracle |
| Ecosystem value | Any RWA-collateral pool on Blend has the YieldBlox exposure |
| Audit | Not requested from the award (not funded). Route: Soroban Security Audit Bank after funding, scope in `docs/security/AUDIT.md` |

## 4. Proposed tranches

The form has Payment 0 (10%, on acceptance) and three tranches: 20% MVP, 30%
Testnet, 40% Mainnet (verify the split; sources disagreed). The MVP and testnet
stages already exist, so the proposal re-bases the tranches on what remains.
Whether the last tranche is a mainnet pilot is **the owner's decision**: the
repo treats mainnet as out of scope today and `docs/operations/MAINNET.md` lists its gates.
If mainnet is not wanted, say so early; the handbook says SCF can accept a
testnet-only final tranche only for jurisdiction reasons.

Total requested: `[OWNER: amount, at most $150,000 in XLM; max timeline 6 months]`.
Budget lines below are hours × rate, filled by the owner.

| Tranche | Deliverables (outcome-based, each verifiable by reviewers) | Verification | Budget |
| --- | --- | --- | --- |
| 1 (20%): Hardening | Close the open review findings: pool-guard admin-transfer cancel and queued-limit cleanup, NAV-oracle input validation, TTL and property tests (`docs/security/AUDIT.md`, THREAT-MODEL open items); redeploy on testnet; reproducible Linux wasm hashes in CI | CI green, `deployment.json` updated, hashes asserted in CI | `[OWNER]` |
| 2 (30%): Pilot on testnet | One real RWA token and one curator run a guarded pool on testnet; governance procedures executed by separately owned signers (NAV step, queued change, guardian pause, admin rotation); attack drills (`docs/project/PILOT.md` §3); published report including what failed. **Required here:** threat model and on-chain monitoring plan, already drafted (`THREAT-MODEL.md`, `RUNBOOK.md`); update them with pilot results | Report in the repo; recorded drill runs; monitor alerts exercised | `[OWNER]` |
| 3 (40%): Mainnet readiness or launch | Audit-bank findings fixed; bounty live (`docs/security/BOUNTY.md`); keeper and monitor as services with external signer; either a capped mainnet pilot pool (`docs/operations/MAINNET.md` §3 gates) or a signed-off readiness package, **per owner's decision** | Contract IDs on mainnet, or the gates checklist with evidence | `[OWNER]` |

Not in the budget (not fundable or not ours): the audit itself, legal entity,
marketing, bounty payouts, past work.

## 5. Budget notes for the owner

- Reviewers dislike inflated budgets: tie every line to a deliverable and to
  hours. The maximum is not expected.
- Do not front-load tranche 1: it must be real development, and tranche
  deliverables should not be a rename of work already done.
- Infrastructure for the pilot (RPC, hosting for keeper and monitor) is a valid
  cost if it supports future development, not past operations.
- Revenue after the grant: `docs/project/REVENUE.md` (flat fee per pool review and an
  optional monitoring subscription; no fee tied to supply cap or verdict).

## 6. What the owner must supply before submitting

1. `[OWNER]` Team: names, roles, Stellar and Soroban experience, links. The
   criteria weigh relevant developers.
2. `[OWNER]` Budget and hours per deliverable; XLM amount; legal entity or
   individual status (compliance and identity checks come before payment).
3. `[OWNER]` Traction or validated need: any reply from Blend curators or RWA
   issuers, and any user of the workbench. Without one, say plainly that the need
   rests on a public incident and the pilot is the validation.
4. `[OWNER]` Mainnet intent (section 4) and jurisdiction constraints.
5. `[OWNER]` Whether any other SDF funding applies (Matching or Enterprise Fund
   entities and overlapping grants are ineligible).
6. Prior SCF awards, if any.

## 7. Prescreen risks to fix first

The internal prescreen rejects vague deliverables, inflated budgets, missing
architecture and misalignment. Known weak spots here: no traction, no named
team in the repo, and a mainnet tranche that the repo itself calls out of scope.
