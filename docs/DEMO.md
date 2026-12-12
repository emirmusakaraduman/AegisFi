# Demo walkthrough (15 minutes, testnet)

Three levels. Each one works without the next. Nothing here needs real funds;
every script refuses a network other than testnet. Prerequisites and versions:
root `README.md`, Quick start.

## 1. Offline: no wallet, no keys (3 minutes)

```sh
corepack pnpm install
corepack pnpm test                     # TypeScript tests
corepack pnpm simulate -- --out report.json   # 23 stress scenarios, YieldBlox replayed
corepack pnpm --filter @aegisfi/web dev       # http://127.0.0.1:3000/workbench
```

In the workbench press **Run the YieldBlox demo**: token card, recommended
parameters, then the stress test with and without the adapter. The demo stops
before any deploy step.

## 2. Read the live testnet deployment (3 minutes, read-only)

The deployed addresses are in `artifacts/deployment.json` (the README table is
generated from it by `pnpm docs:sync`).

```sh
corepack pnpm status                   # health of adapter and pool; exit 0 ok, 1 alert, 2 unreadable
corepack pnpm keeper --once --dry-run  # what a keeper would poke; sends nothing
corepack pnpm monitor --once           # one monitor round (exit 1 while an alert is open)
```

The mock oracles have no feeder: after 15 minutes without a price the adapter
answers `None` and `status` shows `SOURCE_STALE`. That is expected. To demo
live, write a fresh price first (this spends testnet fees from `ADMIN_SECRET`):

```sh
corepack pnpm keeper --once --mock-feed
corepack pnpm status
```

## 3. Your own guarded pool (9 minutes, testnet fees only)

```sh
cp .env.example .env                    # keys are generated into .env and never printed
stellar contract build
node scripts/testnet/src/deploy-oracles.ts --dry-run   # plan first: reads only
node scripts/testnet/src/deploy-oracles.ts             # mock oracle, NAV mock, adapter
node scripts/testnet/src/multisig-admin.ts --dry-run
node scripts/testnet/src/multisig-admin.ts             # 2-of-3 adapter admin
node --conditions=aegisfi-source scripts/testnet/src/setup-pool.ts --dry-run
node --conditions=aegisfi-source scripts/testnet/src/setup-pool.ts   # 11 resumable steps
```

`setup-pool` saves progress after every step; after a network error run the
same command again and it continues. `--fresh` starts over (new pool).
Afterwards: update `artifacts/deployment.json`, then `corepack pnpm docs:sync`.

## What to show, in order

1. **The claim.** `B_max = supply_cap × price_cap × c_factor`: the YieldBlox
   replay in the workbench (about $1,000,000 borrowed without the adapter,
   about $62,000 with it).
2. **The adapter.** `pnpm status`: the answered price against the source price,
   the cap, the stored last good price.
3. **A push.** Write a pumped mock price (`mock-oracle` `set_price`, admin key);
   `pnpm status` shows `PRICE_CLAMPED` or `ABOVE_HARD_BAND`, the answer stays at
   or below the cap, and the monitor alerts.
4. **Governance.** A config change goes into the 7-day queue; the guardian can
   cancel it (`GOVERNANCE.md` section 3).
5. **The limits.** A push down is not bounded without a NAV check
   (`docs/decisions/D12.md`, `D17.md`); say so before anyone asks.

## If something fails

| Symptom | Cause and fix |
| --- | --- |
| `STELLAR_NETWORK must be "testnet"` | `.env` is missing or wrong: copy `.env.example` |
| `Friendbot failed ... HTTP 5xx` | Friendbot is busy; the script already retried. Wait a minute and run it again |
| RPC errors (429, timeouts) | Reads retry with backoff; a persistent failure is the RPC, set `RPC_URL` to another testnet endpoint |
| `... not on testnet: run deploy-oracles.ts first` | Testnet was reset or `.env` is stale: run `deploy-oracles.ts`, then `setup-pool.ts --fresh` |
| `The saved setup state was made with other Phase 2 contracts` | Run `setup-pool.ts --fresh` |
| `SOURCE_STALE` / adapter answers `None` | The mock has no feeder: `pnpm keeper --once --mock-feed` |
