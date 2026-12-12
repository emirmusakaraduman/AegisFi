# External audit: scope and how to get one funded

Prepared 2026-12-07. Nothing has been requested or sent.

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

## Scope

| Contract | `src/lib.rs` lines | Tests | Release wasm sha256 (Windows build, 2026-12-07) |
| --- | --- | --- | --- |
| `contracts/aegis-adapter` | 2,047 | 102 unit + 3,000+ parity vectors | `d23fa061…f04ba1b` |
| `contracts/pool-guard` | 727 | 17 | `7ab72a8b…13ecd22` |
| `contracts/mock-oracle` | 230 | testnet only, **out of scope** | — |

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
   above a limit), rescaler acceptance for Precept (`docs/PRECEPT.md`).

## Package to hand over

- Commit hash and this file; `docs/THREAT-MODEL.md`, `GOVERNANCE.md`,
  `docs/decisions/D*.md`, `docs/INTERFACES.md` (Blend facts with line
  references).
- Reproduce: `stellar contract build`, `cargo test --workspace`,
  `cargo clippy --workspace --all-targets -- -D warnings`; mutation testing
  runs weekly in CI (`.github/workflows/mutants.yml`) and on demand.
- Known accepted risks, stated up front so they are not reported as findings:
  USDC de-peg (D2), downward manipulation is measured not enforced (D12, D14),
  the cap price returned during a long hold above band (D15), the NAV oracle is an
  untrusted root (§27.2).
- Testnet deployment addresses (`docs/INTERFACES.md` §25.4, §28.4). The D18
  guard and D19 adapter are **not deployed yet**: deploy them on a new pool
  before the audit so the auditor reads deployed code.

## Before requesting

- Freeze the contracts (no D20 during the audit).
- Rebuild on Linux in CI and record those hashes; the hashes above are from a
  Windows build and may differ.
- Close the open items in `docs/THREAT-MODEL.md`.
