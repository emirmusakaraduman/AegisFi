# @aegisfi/testnet-scripts

Testnet setup scripts. **Testnet only**: every script refuses any network
passphrase other than `Test SDF Network ; September 2015`.

## Conventions (all scripts)

- **Dry run.** `deploy-oracles.ts`, `multisig-admin.ts` and `setup-pool.ts`
  accept `--dry-run`: they read `.env` and the chain and print what would
  happen. No key is generated, no file is written, nothing is sent. `keeper.ts`
  has had `--dry-run` since D15. `status`, `monitor` and `nav-watch` are
  read-only anyway.
- **Retries.** Reads (simulations, ledger entries, Horizon) and friendbot calls
  are retried with exponential backoff on network faults, timeouts, HTTP 429
  and 5xx (`src/retry.ts`); a contract error or a 4xx is never retried.
  A transaction is never rebuilt: `send` resends the same signed transaction
  on `TRY_AGAIN_LATER` and polls past its time bound, so it cannot land twice.
- **Idempotency.** `deploy-oracles` reuses contracts with the same wasm and
  refuses to replace a live adapter without `--force` (a pool's oracle is
  immutable). `setup-pool` saves each finished step and is bound to the Phase 2
  contracts in `.env`; `deployOnce` derives contract IDs from a fixed salt.
  `keeper` and `monitor` keep no state a restart can lose.
- **Stopping.** `keeper` finishes the round in progress on Ctrl+C or SIGTERM;
  five failed rounds in a row print a warning (the stored price is ageing).
- **Secrets.** Generated into `.env` (git-ignored) before anything is sent,
  never printed.
- **Exit codes** (`--once`, `status`): 0 fine, 1 an alert or a failed poke, 2
  bad input or a read that failed.

## Phase 2: deploy the oracles

```sh
stellar contract build                       # from the repo root
node scripts/testnet/src/deploy-oracles.ts   # or: pnpm deploy:oracles (root, does both)
```

`src/deploy-oracles.ts`:

1. Creates `.env` from `.env.example` if it does not exist.
2. Uses `ADMIN_SECRET` and `GUARDIAN_SECRET` from `.env`. If one is empty, it
   generates a new testnet key, writes it to `.env` (git-ignored) and funds it
   with friendbot. Secrets are never printed. The guardian (D10) must differ
   from the admin: it may only put the pool on ice through the pool guard (D15)
   and cancel queued config, source and ref-updater changes, never its own replacement.
3. Uploads `mock_oracle.wasm` and deploys it with
   `(admin, base = Other(USD), decimals = 14, resolution = 300)`, like
   Reflector Pulse on mainnet (docs/INTERFACES.md §14.2).
4. Uploads `aegis_adapter.wasm` and deploys it with
   `(admin, guardian, source_oracle = mock)`. The adapter reads its decimals
   from the mock.
5. Writes `MOCK_ORACLE_ID`, `MOCK_ORACLE_WASM_HASH`, `AEGIS_ADAPTER_ID`,
   `AEGIS_ADAPTER_WASM_HASH` to `.env` right after each deploy.
6. Reads the contracts back from the chain (admin, decimals, base, source,
   `assets() = []`, `lastprice` of an unconfigured asset = `None`, wasm hashes)
   and exits non-zero if anything differs.

Running it again reuses the contracts in `.env` if their on-chain wasm equals
the local build and their admin and source still match. A new mock always
redeploys the adapter. `--force` redeploys both.

No asset is configured on the adapter here. Phase 4 sets an `AssetConfig` per
pool reserve.

Unit tests (`pnpm test`) cover the `.env` writer, the testnet guard, SEP-40
`Asset` encoding and the wasm hash helpers. They do not touch the network.

## Multisig adapter admin (D6)

```sh
node scripts/testnet/src/multisig-admin.ts --signers 3 --threshold 2   # or: pnpm multisig:admin (root)
```

1. Unless `.env` already has `MULTISIG_ADMIN_ACCOUNT`, creates a fresh account
   (friendbot), N new signer keys of weight 1, all three thresholds M and
   master weight 0, in one classic transaction. The keys are written to `.env`
   before anything is sent and are never printed.
2. Checks the account on Horizon: thresholds, weights, no master key, no
   extra signers.
3. `set_admin(multisig)` signed by `ADMIN_SECRET`, then `accept_admin()` with
   the multisig as transaction source, signed by M of its N keys.
4. Reads back `admin() = multisig` and `pending_admin() = None`.

Soroban checks a classic account's auth against its signers and its medium
threshold (soroban-env-host 30.0.1 `src/auth.rs:106-109`,
`builtin_contracts/account_contract.rs:185-258`, at most 20 signatures). With
every threshold at M, any action of the account needs M keys.

The adapter must run the two-step wasm: an older one is detected
(`pending_admin` missing) and the script asks for `deploy-oracles.ts --force`.
`deploy-oracles.ts` accepts the multisig as the adapter's admin when it reuses
a deployment. From then on adapter admin calls (Phase 4 `set_asset_config`)
are signed by M of the multisig keys. The mock oracle keeps the single
`ADMIN_SECRET` key.

Unit tests cover the plan limits, the SetOptions operations, the Horizon check
and the `.env` secret parsing.

## Phase 4: end-to-end pool

```sh
stellar contract build
node scripts/testnet/src/deploy-oracles.ts
node scripts/testnet/src/multisig-admin.ts
node --conditions=aegisfi-source scripts/testnet/src/setup-pool.ts   # --fresh to start over
```

`src/setup-pool.ts` (needs the Phase 2 contracts and the multisig admin):

1. Mock RWA `AEGRWA`: issuer flags AUTH_REQUIRED + AUTH_REVOCABLE +
   AUTH_CLAWBACK_ENABLED (checked on Horizon), then its SAC.
2. Writes the risk engine's ref price to the mock oracle at the ledger's time.
3. Adapter: RWA `Guarded`, USDC `Fixed` (D2), signed by M of the multisig keys.
4. Our own Blend v2 stack (D9): BLND/USDC issued by the admin key, comet
   BLND:USDC 80/20, emitter, pool factory, backstop, all from the vendored
   blend-utils wasm in `wasm/blend/` (hashes checked); then the pool with
   `oracle = aegis-adapter`. Separate-transaction `init` calls are checked
   afterwards (front-running).
5. Reserves from the risk engine's recommendation (run live on the USTRY card,
   saved to `deployments/risk-report.local.json`), set in status 6 and read back.
6. Whale mints BLND:USDC LP and deposits it in the backstop until
   `blnd^4 × usdc ≥ 1e25`.
7. `set_status(0)`.
8. `set_authorized(pool)` and `set_authorized(liquidator)` on the RWA SAC.
9. A lender supplies USDC; the borrower supplies RWA collateral and borrows
   5,000 USDC (wallet delta and pool positions checked; HF and B_max logged).
10. Pool admin → the multisig (`propose_admin` + `accept_admin`).

New keys (`RWA_ISSUER_SECRET`, `WHALE_SECRET`, `BORROWER_SECRET`,
`LIQUIDATOR_SECRET`) are generated into `.env` when empty and never printed.
Progress is saved in `deployments/testnet.local.json` (addresses only) and a
re-run continues after the last finished step. The state is bound to the mock
oracle, adapter and adapter admin in `.env`; if they changed, the script
refuses and asks for `--fresh`.

Current pool (2026-12-06, after D14): `CDCX3V4FMACLT3AJYL6GLIVZNN2OGPONCFOXXMS3QYRHAYVDDDT3PIG2`. All addresses: docs/INTERFACES.md §23.3 (earlier runs: §22.3, §20.8, §17.2).

Unit tests cover the Blend type encoders, Blend's reserve validation, the
backstop threshold, contract-ID derivation, exact HF / cap price / B_max
(YieldBlox: 13,003 × 1.071 × 0.80 = 11,140.9704 USDC) and the state binding.

## Keeper (D15)

```
pnpm keeper                 # every 300 s until stopped
pnpm keeper --once          # one round (cron / Task Scheduler)
pnpm keeper --once --dry-run
```

`pnpm keeper` (`scripts/testnet/src/keeper.ts`) calls `poke(asset)` for every Guarded asset when a poke would store a newer record (fresh, not above the hard band) and the stored price is at least 15 min old (`--refresh`); every 5 min (`--interval`), or one round with `--once` for a scheduler. `--dry-run` only prints the decisions. The key (`KEEPER_SECRET`) only pays fees; it is created and funded on first run.

Each round reads the adapter's assets, the source oracle's `lastprice` and the
adapter's `last_good_price`, decides per asset (`keeper-core.ts` `planPokes`,
tested in `test/keeper-core.test.ts`) and prints one line each. It does not
poke while the source is stale or above the hard band: the contract would
store nothing. If the stored price is missing or older than 6 h and cannot be
refreshed, the line carries a warning and `--once` exits 1. On testnet the
mock oracle has no feeder, so the source goes stale 15 min after the last
`set_price`; the keeper then skips until a fresh price is written.
