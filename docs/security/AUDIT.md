# External audit: scope and how to get one funded

Prepared 2026-12-07, figures re-checked against the code on 2026-12-15. Nothing has been requested or sent.

**Redeployed 2026-12-15:** the hashes below are the testnet contracts, which now carry
the hardening round: `apply_nav_oracle` refuses a feed that does not price every
NAV-checked asset; `pool-guard.cancel_pool_admin_proposal` (admin or guardian)
withdraws a proposal already made to the pool; a pool-guard admin change also
drops queued limits of assets the pool does not list yet; admin and guardian
stay two keys on every change (`SameAdminAndGuardian`). Earlier pools stay on
chain.

## Funding: Soroban Security Audit Bank

The Stellar Development Foundation's Soroban Security Audit Bank pays for
third-party audits of Soroban contracts, but **only for projects funded by the
Stellar Community Fund (SCF)**, in categories that include financial protocols.
Eligible teams get an intake form by email and are usually matched with an
audit firm within about two weeks; the firm publishes the report after fixes
are verified. Read on 2026-12-07 from:

- https://stellar.org/grants-and-funding/soroban-audit-bank
- https://stellar.gitbook.io/scf-handbook/supporting-programs/audit-bank
- https://stellar.gitbook.io/scf-handbook/supporting-programs/audit-bank/official-rules

The rules (cost share, deadlines, audit firm list) change between SCF rounds:
read the official rules page before applying. **Path for AegisFi:** apply to an
SCF round (AegisFi fits as security infrastructure for Blend), then request the
audit through the Audit Bank once the contracts are frozen.

## Candidate firms and timeline

The Audit Bank matches the firm after funding; the list below is for the owner's
expectations, not a choice we can make. SDF's launch announcement named six
pre-approved firms (OtterSec, Veridise, Runtime Verification, CoinFabrik,
Quarkslab, Coinspect), and audited-project listings also show Certora, Hacken
and Decurity, so the current list is longer. Read the official rules page for
the current one before applying.

| Step | Who | When (estimate) |
| --- | --- | --- |
| Pilot report and parameter review | AegisFi, curator, issuer | weeks 1-4 of the pilot (`docs/project/PILOT.md`) |
| SCF Build application (`docs/project/SCF.md`) | owner | next round after the pilot has a partner |
| Freeze the contracts (no D20) and tag | owner | on funding |
| Audit Bank intake form and firm match | SDF | about 2 weeks after the request |
| Audit, fixes, re-review, public report | firm, AegisFi | weeks to a few months; unknown until a firm quotes it |
| Mainnet gates (`docs/operations/MAINNET.md` section 3) | owner | only after the report is public |

The timing is an estimate from the Audit Bank's published process, not a
commitment from anyone.

## Scope

| Contract | `src/lib.rs` lines | Tests | Release wasm sha256 (built with the pinned toolchain; the testnet deployment) |
| --- | --- | --- | --- |
| `contracts/aegis-adapter` | 1,860 + `src/price.rs` 584 | 136 unit (6 run the real Blend pool wasm) + about 12,700 pure parity vectors (`packages/simulator/test/fixtures/adapter-vectors.json`) | `84048aeb…340d0` |
| `contracts/pool-guard` | 792 | 34 | `775a9c40…436cf` |
| `contracts/mock-oracle` | 267 | testnet only, **out of scope** | — |

Off-chain code (analyzer, risk engine, simulator, monitor, keeper, web) is out
of scope for a contract audit; the simulator is a TS copy of the adapter's
price logic, tied to it by the parity vectors (`docs/INTERFACES.md` §18).

## What we want the auditor to check (priority order)

1. **The B_max claim.** With the adapter as the pool's oracle, borrowing
   against a Guarded collateral is bounded by `supply_cap × ref × (1 + cap) ×
   c_factor` for any source price and any sequence of `lastprice`, `poke`,
   `set_ref_price` calls (D2, D14–D17). Pool guard limits (D18) keep the pool
   admin under the same bound.
2. **Liveness.** `lastprice` must not return `None` or trap for a configured
   asset with a fresh source price (D15), so liquidations keep working; D19's
   standby must not outlive `fallback_secs` nor rise above the stored price.
3. **Governance.** Every structural change goes through the 7-day queue,
   expires 7 days after its ETA (D16), and the guardian can only cancel or
   pause (D10, D15); two-step admin transfer (D6).
4. **Downward path.** The ref updater cannot push the answer below the live
   source by more than `cap` (D16), and the NAV check can only hold a price
   up, never lower it (D17).
5. **Storage and TTL.** `extend_ttl`, persistent entry footprints of
   `lastprice` (read-only) and `poke`, the 64-asset limit.
6. **Pool guard.** `admin_call` refusals (`propose_admin`, reserve changes
   above a limit), rescaler acceptance for Precept (`docs/architecture/PRECEPT.md`).

## Package to hand over

- Commit hash and this file; `docs/security/THREAT-MODEL.md`, `GOVERNANCE.md`,
  `docs/decisions/D*.md`, `docs/INTERFACES.md` (Blend facts with line
  references).
- Reproduce: `stellar contract build`, `cargo test --workspace`,
  `cargo clippy --workspace --all-targets -- -D warnings`; mutation testing
  runs weekly in CI (`.github/workflows/mutants.yml`) and on demand. Every push
  also runs `cargo deny check advisories`, `pnpm audit --prod` and a gitleaks
  scan (`docs/security/THREAT-MODEL.md` A20); the contract steps are pinned to the
  toolchain in `rust-toolchain.toml` and a SHA-256-checked stellar-cli.
- Known accepted risks, stated up front so they are not reported as findings:
  USDC de-peg (D2), downward manipulation is measured not enforced (D12, D14),
  the cap price returned during a long hold above band (D15), the NAV oracle is an
  untrusted root (§27.2).
- Testnet deployment addresses: `artifacts/deployment.json` (one source; the README table is generated from it). The D18
  guard and D19 adapter are deployed on testnet since 2026-12-12 (§30.1), so the
  auditor can read deployed code.

## Before requesting

- Freeze the contracts (no D20 during the audit).
- Reproducible build: CI builds on Linux and asserts the hashes against
  `artifacts/wasm-hashes.json`; see `docs/operations/REPRODUCIBLE-BUILD.md`.
- Close the open items in `docs/security/THREAT-MODEL.md`.
