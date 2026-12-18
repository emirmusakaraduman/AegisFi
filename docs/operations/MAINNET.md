# Mainnet design (not a setup)

AegisFi runs on testnet only. This page says what a mainnet deployment would
have to change and what must be true before anyone is asked to trust it. It
sets nothing up and every item is a proposal. Mainnet deployment is out of the
project's current scope; nothing here is a commitment or a date.

## 1. What stays the same

The contracts, the 7-day timelock, the 2-of-3 admin, the separate guardian, the
`ref_updater` limits, the pool guard and the bound
`supply_cap × cap price × c_factor × l_factor_debt / p_debt` do not change
between networks. The proof page and the tests are the evidence for them.

## 2. What changes

| Area | Testnet | Mainnet |
| --- | --- | --- |
| Price source | mock oracles the admin writes | Reflector Pulse (SEP-40, 14 decimals, 300 s); Beam is not compatible (INTERFACES.md). A source whose `lastprice` can return an old price is handled by `max_age_secs` |
| NAV feed | second mock | a real, independent NAV feed or no D17 check: without one, falls pass as in D16 and the pool is told so. The D19 standby needs the same feed |
| Blend | our own v2 stack (D9) | an existing mainnet v2 pool, or a new one through the Blend pool factory, with the adapter as its oracle. The oracle address cannot be changed in a pool, so this is decided at pool creation |
| Keys | secrets in `.env` | no secret on a server except the keeper's fee key, and that one behind an external signer (`signer.ts`, RUNBOOK.md §5); admin signers on hardware wallets in three places; guardian on its own key and device |
| USDC | testnet SAC | Circle's USDC, fixed price (D2). The accepted risk is a USDC de-peg: `usdc-depeg` scenario, `FIXED_PEG_BREAK` alarm, GOVERNANCE.md §3.7 |
| Fees | friendbot | the keeper account funded by hand with a small balance and a low-balance alert |
| Monitoring | a developer's machine | a host with the keeper and monitor as services, PagerDuty and Telegram, dead man's switches for both (RUNBOOK.md) |

## 3. Gates before a first mainnet pool

None of these exists yet; each one is a reason to wait.

1. **An independent audit** of `aegis-adapter` and `pool-guard`, with findings
   fixed and a re-review of the fixes. `docs/security/AUDIT.md` is our own review and
   says so.
2. **A bounty** that is live before funds are, sized against the bound, not
   against the TVL.
3. **A pilot pool** with a curator and an issuer (PILOT.md), starting with a
   supply cap a small fraction of the risk engine's recommendation and a
   reserve limit (D18) at that fraction, raised only through the 7-day queue
   after the keeper, monitor and drills have run clean for a set period.
4. **Reproducible wasm**: the deployed hashes equal
   `artifacts/wasm-hashes.json` built by the release workflow
   (`docs/operations/REPRODUCIBLE-BUILD.md`), and the release's proof file shows every
   claim passing at that commit.
5. **Two incident drills** from RUNBOOK.md §6 done on the mainnet monitor with
   test alerts, including a page that reached a human.
6. **A published admin set**: the three signer addresses, their holders' roles,
   the guardian and the ref updater, so anyone can check who can do what.

## 4. Rollout shape

1. Deploy the adapter with the final wasm; configure the assets; queue nothing.
2. Create the pool with the adapter as oracle and the guard as admin; set the
   reserves at the low supply cap and the matching guard limits.
3. Run keeper and monitor for the agreed period with no borrowing (status 2,
   on ice).
4. Open borrowing (status 0) with the cap low. Raise it in steps through the
   timelock; each step needs a clean `pnpm status` and the backtest and stress
   reports re-run on fresh data.
5. A reserve is never raised by anything but the queue; the guardian can pause
   new borrowing at any step, and repay, withdraw and liquidation keep working.

## 5. What this design does not solve

- A price source that is wrong in a way that stays inside the bands for a long
  time. The bound holds; the loss is limited to the bound, not zero.
- A fully correlated crash of the collateral and the market it liquidates in
  (`liquidity-crunch` scenario): c_factor is the defence, and it is set from
  data that has not seen a crisis (VALIDATION.md §2).
- A compromised admin multisig. Its power is exactly what the timelock and the
  guardian are for; a signer set that is not independent defeats them.
- Anything outside the pool: the issuer's own powers (freeze, clawback) are
  priced into h_iss, not removed.

Multi-source price and TWAP are not part of this design (D17 is the only
second source, and only for a fall).
