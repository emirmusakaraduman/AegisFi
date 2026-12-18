# Security policy

AegisFi is **unaudited, testnet-only** software. No funds of value should depend
on it. Reports are still welcome and taken seriously, because the project's
claim is a security claim.

## Reporting a vulnerability

Please do **not** open a public issue for a vulnerability.

Use GitHub's private vulnerability reporting for this repository:
<https://github.com/emirmusakaraduman/AegisFi/security/advisories/new>

Include the affected component and commit, a description of the impact, and, if
you can, a reproduction (a failing test is ideal).

## What is in scope

- `contracts/aegis-adapter` and `contracts/pool-guard`: anything that lets a
  price, a borrow or a governance action exceed the bounds described in
  `docs/security/THREAT-MODEL.md` (the `B_max` claim, D1–D19).
- `packages/simulator` where it diverges from the adapter (parity vectors).
- `apps/web` and `scripts/testnet`: key or secret exposure, transaction
  construction that differs from what the user is shown, SSRF, injection.

Out of scope: `contracts/mock-oracle` (testnet only), third-party code (Blend,
Reflector, the Stellar SDK), and findings that need a compromised admin
multisig or a compromised Stellar network.

## What to expect

This is a small project without a funded bounty program yet. Reports are
acknowledged on a best-effort basis, and a fix or a written assessment follows
as soon as practical. A bug bounty is planned after the independent audit
(`docs/security/AUDIT.md`); the draft program is `docs/security/BOUNTY.md`. Reporters are credited in the fix unless they prefer not to
be.

Please give reasonable time to fix before public disclosure, and do not test
against anything but your own testnet accounts and deployments.
