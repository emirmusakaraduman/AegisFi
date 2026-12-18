# Draft: the Blend team (questions, not a pitch)

Nothing has been sent. Add the recipient and your name and contact first, and
check every number against the repository.

**Subject:** Questions about Blend v2's oracle interface, from an open-source RWA price guard

Hello `<name>`,

I'm building AegisFi, an open-source oracle adapter and pool admin contract for
Blend v2 pools that take tokenized assets as collateral (testnet only, not
audited; https://github.com/emirmusakaraduman/AegisFi). It came out of the
22 February 2026 YieldBlox loss. We did not find a bug in Blend: the pool's
oracle configuration let one thin price decide a borrow. We run your pool wasm
unmodified in our tests (`contracts/aegis-adapter/src/test/blend_pool.rs`).

We rely on a few facts we read from your source and would rather confirm than
assume. Short answers are enough:

1. Blend calls only `decimals()` and `lastprice(Asset::Stellar(..))` on the pool's
   oracle. Is that interface stable across v2 releases, and would a change be
   announced?
2. A price older than 24 hours, or not positive, makes the transaction fail
   (`InvalidPrice`, #1210) and freezes borrowing, collateral withdrawal and
   liquidation of that asset. Is that intended as a hard rule, or is a softer
   behaviour planned?
3. A pool's oracle address cannot be changed after creation. Is that
   permanent? It decides whether a guard like ours can protect existing pools.
4. Is there a way for a pool admin to cancel a `propose_admin`? We replace the
   pending address with our own contract's, and tested that the real pool wasm
   accepts it; we would like to know it is not accidental.
5. Would you want a pool created with a guarded oracle to be marked or listed
   in some way (a registry entry, a tag in the factory), and what would you
   need from us for that to be useful rather than misleading?

If any of this is useful to Blend, we would also like your view on whether a
testnet pilot with a curator and an RWA issuer (`docs/project/PILOT.md`) is worth
doing. No cost, and we publish what held and what did not.

`<your name, contact>`
