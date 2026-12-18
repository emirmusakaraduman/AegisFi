# Bug bounty: program draft

**Not live.** `SECURITY.md` says there is no funded bounty today; this is the
program to launch once there is money behind it, which `docs/operations/MAINNET.md` makes
a gate before mainnet. Amounts are the funder's to set. Platform choice (an
audit-contest or bounty platform, or a self-run program with a published
policy and an escrow) is open.

## 1. Scope

In scope, on the frozen commit that the audit reviewed and on its testnet or
mainnet deployments:

- `contracts/aegis-adapter` and `contracts/pool-guard`.
- `packages/simulator` where it diverges from the adapter (the parity vectors
  are the contract between the two).
- `apps/web` signing flow and `scripts/testnet` key handling: a way to make a
  user sign something other than what the preview shows, to leak a secret, or
  to reach an internal host.

Out of scope: `contracts/mock-oracle`, Blend, Reflector, the Stellar SDK and
network; findings that require a compromised admin multisig, a compromised
issuer or a compromised Stellar network; the accepted risks in
`docs/security/AUDIT.md` (USDC de-peg D2, measured-not-enforced downward moves D12/D14,
the cap price during a long hold above band D15, the NAV oracle as an
untrusted root); social engineering; denial of service against public RPCs.

## 2. Severity, tied to the claim

The project's claim is `borrow ≤ supply_cap × cap price × c_factor`
(`docs/security/THREAT-MODEL.md`). Severity follows from what a finding does to it.

| Severity | Examples |
| --- | --- |
| Critical | Any sequence of calls that lets a borrow exceed the bound; a way for a non-admin to change a config, a reference price or the pool's admin; a way to make `lastprice` return a price above the cap |
| High | `lastprice` returns `None` or traps for a configured asset with a fresh source (liquidations stop, D15); the guardian can do more than cancel or pause; the timelock can be skipped or a queued change survives its expiry |
| Medium | A downward answer below the source by more than allowed (D16, D17); storage or TTL behaviour that lets state expire; a pool-guard limit that can be bypassed without moving the bound |
| Low | Event or view output that misreports state; documentation that contradicts the code in a way that misleads an operator |

A failing test against the frozen commit is the best report. The reporter's
severity is a proposal; the final call is documented with its reason.

## 3. Rules and safe harbour

- Test only on your own testnet accounts or a local environment. Never touch a
  mainnet pool you do not own, and never move other people's funds.
- Report privately (`SECURITY.md`) and give a reasonable time to fix before any
  disclosure; a default of 90 days, shorter once a fix is released.
- Good-faith research within these rules is not pursued legally by the project
  (the final wording needs a lawyer; `docs/operations/MAINNET.md` §3).
- First valid report of a given issue is rewarded; duplicates are credited.
- Reports found by the auditor before launch, or already listed as known, are
  not eligible.
- Credit in the advisory unless the reporter prefers otherwise.

## 4. Rewards (proposal)

Size the pool against **what the bound allows an attacker to take**, not
against TVL: a critical finding is worth about what it could take before the
guardian responds. A formula to start from, to be replaced by the funder's
numbers:

| Severity | Reward |
| --- | --- |
| Critical | `<x>` % of the largest `B_max` of any live pool, with a floor of `<amount>` and a cap of `<amount>` |
| High | `<amount>` to `<amount>` |
| Medium | `<amount>` to `<amount>` |
| Low | `<amount>` or credit |

Pay in a stable asset on Stellar, or the platform's method. Funding is
committed before launch and the policy says where.

## 5. Process

1. Acknowledge within `<2>` business days.
2. Triage and severity within `<7>` days, with the reproduction run on the
   frozen commit.
3. Fix with a test; the reporter reviews the fix on request.
4. Reward paid within `<14>` days of the fix being verified.
5. Public advisory and, for anything above Low, a note in `docs/security/AUDIT.md`.

## 6. Before launch

- Audit done and fixes verified (`docs/security/AUDIT.md`).
- Funds committed; policy published at the repository and the site; platform
  or escrow chosen.
- `SECURITY.md` updated to point here and to stop saying "planned".
