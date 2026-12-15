# Development guide

For contributors. `CONTRIBUTING.md` has the short checklist; this page has the
map and the commands. The project's working notes in `CLAUDE.md` are for the
coding assistant used on this repo; nothing here depends on reading them.

## Repository map

```
contracts/aegis-adapter   Soroban oracle adapter (design decisions D1-D19)
contracts/mock-oracle     testnet SEP-40 mock (the admin writes prices)
contracts/pool-guard      Blend pool admin (D15, D18): guardian pause, reserve limits
packages/analyzer         token and issuer analysis, order book, AMM, risk card
packages/risk-engine      parameter recommendations, manipulation cost, pool scan
packages/simulator        stress scenarios; same logic as the adapter (parity vectors)
apps/web                  Next.js 16 + Freighter (landing, workbench, proof, methodology)
scripts/testnet           deploy, setup-pool, keeper, monitor, status, nav-watch, doctor
scripts/proof             site claims (claims.json -> apps/web/data/proof.json)
scripts/build, scripts/docs  reproducible wasm hashes, generated README/INTERFACES blocks
docs/                     INTERFACES, GOVERNANCE, THREAT-MODEL, decisions/, ...
artifacts/                deployment.json (addresses), wasm-hashes.json (expected hashes)
```

## Toolchain

Node 24 and pnpm via `corepack enable` (`corepack pnpm ...` if `pnpm` is not on
the path). Rust, the wasm target and the Stellar CLI are pinned in
`rust-toolchain.toml` and `artifacts/wasm-hashes.json`. `soroban-sdk 30` refuses a
plain `cargo build`: build contracts with `stellar contract build`.

## The checks CI runs

```
pnpm typecheck && pnpm lint && pnpm test
stellar contract build && cargo test --workspace --locked
cargo clippy --workspace --all-targets -- -D warnings
pnpm docs:check          # README address table, INTERFACES index
pnpm proof               # reruns the tests behind every site claim
pnpm build:verify        # wasm hashes equal artifacts/wasm-hashes.json
```

Property tests in `contracts/aegis-adapter/src/test/properties.rs` use fixed
seeds. `AEGIS_PROP_SEED=<number> cargo test -p aegis-adapter properties` mixes in
a seed; CI sets a random one and prints it, so a failure reproduces.

CI also uploads page screenshots (375, 768, 1440 px) as an artifact. There is no
Rust coverage job yet: the contract tests import the release wasm, so
`cargo llvm-cov` needs the stellar-cli build step first. The Freighter end-to-end test
(`pnpm --filter @aegisfi/web e2e:freighter`) is **not** in CI: it needs the
Freighter extension, a funded testnet account and the project's `.env` keys,
none of which belong on a shared runner. Run it by hand before a release.

## When you change the adapter's price logic

1. `AEGIS_WRITE_VECTORS=1 cargo test -p aegis-adapter` regenerates the parity
   vectors the simulator checks (`packages/simulator/test/fixtures/`).
2. `pnpm test` (the simulator must still agree), then `pnpm proof`: test lines
   move, and the committed `apps/web/data/proof.json` must be refreshed.

## When a contract changes (there is no upgrade function)

A changed contract needs a new wasm on testnet. Testnet only; secrets stay in
`.env`.

```
stellar contract build
node scripts/testnet/src/deploy-oracles.ts --dry-run --force   # read-only plan
node scripts/testnet/src/deploy-oracles.ts --force             # mock, NAV mock, adapter
node scripts/testnet/src/multisig-admin.ts                     # 2-of-3 adapter admin
node --conditions=aegisfi-source scripts/testnet/src/setup-pool.ts --fresh
node scripts/build/wasm-hashes.ts --write                      # then --check
```

Then update `artifacts/deployment.json` (ids and the hashes read back with
`stellar contract fetch`), run `pnpm docs:sync` and `pnpm proof`, and note the
change in `docs/AUDIT.md`. Old pools stay on chain with their old behaviour;
say so in `docs/THREAT-MODEL.md`.

## Design decisions

`docs/decisions/D*.md` explain each rule and its cost. A change that touches one
needs a note there, not only a code change.
