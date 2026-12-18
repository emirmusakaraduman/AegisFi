# Draft: Etherfuse

**Subject:** A price guard for Stablebonds used as Blend collateral (testnet pilot)

Hello Etherfuse team,

On 22 February 2026 the YieldBlox pool lost about $10–11M after USTRY's oracle
price was pushed on a thin market: 13,003 USTRY (about $1.05 each) were
enough to borrow 1,000,196.70 USDC. Blend had no bug; the pool trusted a price
nothing bounded.

AegisFi is an open oracle adapter for Blend v2 pools, built for tokens like
yours. It sits between the pool and the price source and:

- caps each collateral price at a reference value plus a small margin, so the
  most anyone can borrow against USTRY is `supply cap × capped price ×
  c_factor`. Replaying the YieldBlox parameters through it gives about
  11,100 USDC instead of about 1,000,000;
- lets real falls through at once, so liquidations keep working;
- can hold an unconfirmed fall at a line set by an independent NAV feed
  (on mainnet that could be the RedStone USTRY feed or your own published
  NAV), so a single pushed-down print cannot liquidate borrowers.

Every claim is backed by named tests: <site>/proof. Design decisions and
governance (7-day timelocks, multisig, a guardian that can only stop new
borrowing): <site>/decisions.

We would like to run a four-week testnet pilot with you (plan attached,
`docs/project/PILOT.md`):

1. Week 1: review the analyzer's risk card for USTRY and CETES together;
   agree on the NAV source and its cadence.
2. Week 2: agree on the pool parameters from the risk engine and simulator.
3. Weeks 3–4: deploy on testnet, run governance and attack drills, write up
   what held.

What we would need from you: your NAV publication (feed or history), your SAC
admin and clawback policy, and whether pools would be authorized for
AUTH_REQUIRED tokens. No mainnet deployment and no cost to you; the contracts
are not yet externally audited, and an audit is planned before any mainnet use.

Would a 30-minute call in the next two weeks work?

<name, contact>

---
Before sending: check the YieldBlox figures and the 11,100 USDC result
against `packages/simulator` output; replace `<site>`; attach `docs/project/PILOT.md`.
