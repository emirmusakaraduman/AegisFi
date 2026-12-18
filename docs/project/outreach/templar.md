# Draft: Templar Protocol

**Subject:** AegisFi oracle adapter behind your sep40-rescale-adapter on Precept

Hello Templar team,

We read Precept at `6da63a5` and its changes from Blend v2 to see whether
AegisFi, an open price-guard adapter for Blend v2 pools, can serve a Precept
market. Short version (`docs/architecture/PRECEPT.md`, attached):

- Precept reads the same two oracle functions as Blend (`decimals`,
  `lastprice`) but requires 7 decimals. Our adapter answers in its source's
  decimals (14 for Reflector), so the chain would be
  pool → your `sep40-rescale-adapter` → AegisFi adapter → Reflector.
- Our pool guard contract (the pool's admin; a guardian can put the pool
  on ice, everything else is a multisig) now accepts that chain: it checks
  that the rescaler's source is the adapter, that it has no aliases and that
  it answers in 7 decimals.
- Precept fixing reserve parameters after activation is stronger than our
  own reserve limits; the two fit together.
- With no backstop, bad debt goes to lenders. Our risk engine sizes supply
  caps against a backstop today; a Precept mode would size them by the loss
  lenders accept. We would like your view on that.

What AegisFi adds for a Precept RWA market: a capped collateral price (the
most anyone can borrow is `supply cap × capped price × c_factor`, whatever
the source says), falls passed through at once so liquidations work, an
optional NAV check that holds unconfirmed falls, and a monitor with alerts.
Tests behind each claim: <site>/proof.

Questions for you:

1. Is the rescaler meant to sit in front of other adapters, and is an audit
   of it planned?
2. Is there a Precept testnet pool we could point a pilot at, or should we
   deploy one?
3. Would you consider a joint testnet pilot (four weeks, `docs/project/PILOT.md`)?

<name, contact>

---
Before sending: we have not run against a deployed Precept pool; say so if
asked. Replace `<site>`; attach `docs/architecture/PRECEPT.md`.
