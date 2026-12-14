# Draft: a Blend pool curator

**Subject:** A tested bound on RWA collateral for a new Blend v2 pool

Hello `<name>`,

We build AegisFi, an open-source oracle adapter and pool admin for Blend v2
pools that take tokenized assets as collateral. It exists because of the
22 February 2026 YieldBlox loss: Blend had no bug, the oracle configuration let
one thin price decide a 13,003 USTRY position's borrow of about $1.0 M USDC.

What it does, in one test you can run: the vendored Blend v2 pool wasm with our
adapter as its oracle lends at most `supply cap × price cap × c_factor`
(11,141 USDC for that position) when the price is pushed ×2 to ×1,000, where
the same pool without it lends about a million
(`contracts/aegis-adapter/src/test/blend_pool.rs`; every claim has a test on the
site's `/proof` page, and `docs/VALIDATION.md` shows the parameters against 396
days of real market data).

Limits, so you can weigh it: a pool's oracle cannot be changed, so it is for a
**new** pool; it is testnet only and unaudited; calm historical data cannot
prove a crisis.

If you are planning a pool with an RWA reserve, would a four-week testnet pilot
be useful (`docs/PILOT.md`)? We would run the risk engine on your token, agree
the parameters with you, and deliver a written report of what held and what
did not, whatever the result. We charge nothing for the pilot.

<name, contact>

---
Before sending: check every number against the current repository, add your
name and contact, and replace the site address. Nothing has been sent.
