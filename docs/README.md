# AegisFi documentation

Where to start depends on who you are. Every file is in this folder unless a
path says otherwise.

## By reader

| You are | Read, in this order |
| --- | --- |
| **A pool curator or issuer** deciding whether to use it | [`PITCH.md`](PITCH.md) → [`PILOT.md`](PILOT.md) → [`../GOVERNANCE.md`](../GOVERNANCE.md) |
| **A reviewer or auditor** | [`THREAT-MODEL.md`](THREAT-MODEL.md) → [`AUDIT.md`](AUDIT.md) → [`decisions/`](decisions/README.md) → [`INTERFACES.md`](INTERFACES.md) |
| **A developer** | [`DEVELOPMENT.md`](DEVELOPMENT.md) (map, checks, redeploy) → [`INTERFACES.md`](INTERFACES.md) (start here: what Blend, SEP-40 and Reflector really do) → [`decisions/`](decisions/README.md) → the root [`README.md`](../README.md) |
| **An operator** running a guarded pool | [`RUNBOOK.md`](RUNBOOK.md) (on call, alert routing) → [`../GOVERNANCE.md`](../GOVERNANCE.md) (roles, delays, runbooks) → [`INTERFACES.md`](INTERFACES.md) §21.8 (monitor), §24.6 (keeper) |
| **Someone reading a pool grade** | [`METHODOLOGY.md`](METHODOLOGY.md) |
| **Anyone who wants to see it run** | [`DEMO.md`](DEMO.md) (15 minutes, testnet) |

## By topic

| Topic | Files |
| --- | --- |
| Design rules and their costs | [`decisions/`](decisions/README.md), D1 to D19 |
| Verified facts about other protocols | [`INTERFACES.md`](INTERFACES.md) |
| Security | [`THREAT-MODEL.md`](THREAT-MODEL.md), [`AUDIT.md`](AUDIT.md) |
| Operating the system | [`RUNBOOK.md`](RUNBOOK.md), [`../GOVERNANCE.md`](../GOVERNANCE.md) |
| Numbers checked against data | [`VALIDATION.md`](VALIDATION.md) |
| What mainnet would need (design only) | [`MAINNET.md`](MAINNET.md) |
| Pool grades | [`METHODOLOGY.md`](METHODOLOGY.md) |
| Compatibility with another market | [`PRECEPT.md`](PRECEPT.md) |
| Pilot plan and outreach | [`PILOT.md`](PILOT.md), [`outreach/`](outreach/README.md) (drafts, nothing sent) |
| Bounty, revenue and SCF application (drafts, nothing submitted) | [`BOUNTY.md`](BOUNTY.md), [`REVENUE.md`](REVENUE.md), [`SCF.md`](SCF.md) |
| What is deployed | [`../artifacts/deployment.json`](../artifacts/deployment.json) |
| What the tests prove | [`../scripts/proof/claims.json`](../scripts/proof/claims.json), the site's `/proof` page |

## Check what is deployed

[`artifacts/deployment.json`](../artifacts/deployment.json) lists the testnet
contracts with their wasm hashes. Anyone can check one against the chain:

```
stellar contract fetch --id <contract id> \
  --rpc-url https://soroban-testnet.stellar.org \
  --network-passphrase "Test SDF Network ; September 2015" --out-file x.wasm
sha256sum x.wasm
```

The result must equal that contract's `wasmSha256`. Matching it to a build of
this repository's source: `pnpm build:verify` (`docs/REPRODUCIBLE-BUILD.md`);
CI asserts the same on Linux against `artifacts/wasm-hashes.json`.
