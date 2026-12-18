# Draft: a Blend pool curator

Numbers re-checked against the repository on 2026-12-15. Nothing has been sent.

**Subject:** Capping what an RWA can borrow in a new Blend v2 pool (YieldBlox replay, open source)

Hello `<name>`,

I'm building AegisFi, an open-source oracle adapter and pool admin for Blend v2
pools that take tokenized assets as collateral. It comes from the 22 February
2026 YieldBlox loss: Blend had no bug, but the pool let one thin price decide
how much a 13,003 USTRY position could borrow (1,000,196.70 USDC).

One test you can run yourself: the vendored Blend v2 pool wasm with our adapter
as its oracle lends at most `supply cap × price cap × c_factor` when the price
is pushed ×2 to ×1,000. For the YieldBlox position that is about 11,141 USDC,
where the same pool without it lends about a million
(`contracts/aegis-adapter/src/test/blend_pool.rs`). Every claim has a named
test on https://aegisfi-nu.vercel.app/proof, and the workbench there runs a
saved USTRY example with no wallet.

Limits, so you can weigh it: a pool's oracle cannot be changed after creation,
so this is for a **new** pool; it is testnet only and not independently
audited; I have no pilot partner yet, so you would be the first.

If you are planning a pool with an RWA reserve, would a four-week testnet pilot
be useful? I would run the risk engine on your token, agree the parameters with
you, and write up what held and what did not, whatever the result. No cost to
you. The plan is in `docs/project/PILOT.md` in https://github.com/emirmusakaraduman/AegisFi.

`<your name, contact>`

---
Before sending: add the recipient and your name and contact. If "I have no
pilot partner yet" is no longer true when you send, change it.
