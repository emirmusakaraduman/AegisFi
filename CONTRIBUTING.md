# Contributing

Thanks for looking. AegisFi is testnet-only and unaudited; read the warning in
`README.md` first, and `SECURITY.md` for vulnerabilities (do not file those as
issues).

## Setup

- Node 24 with pnpm (the version in `package.json`, via `corepack enable`).
- Rust and the Stellar CLI as pinned in `rust-toolchain.toml`.
  Build contracts with `stellar contract build`, not plain `cargo build`.
- The repository map, the CI checks and the redeploy steps are in
  [`docs/operations/DEVELOPMENT.md`](docs/operations/DEVELOPMENT.md).

## Before you open a pull request

```
pnpm typecheck && pnpm lint && pnpm test
stellar contract build && cargo test --workspace --locked
pnpm docs:check
```

- Code, identifiers and comments are in English.
- If you change the adapter's price logic: `AEGIS_WRITE_VECTORS=1 cargo test`
  (regenerates the parity vectors), then `pnpm proof`.
- A changed contract needs a new wasm on testnet (there is no upgrade); see the
  redeploy steps in `docs/operations/DEVELOPMENT.md`, then `pnpm docs:sync`.
- Never commit secrets. `.env` is ignored; use `.env.example` for new keys.
- Design decisions live in `docs/decisions/` (D1–D19). A change that touches
  one needs a note there, not just a code change.

## Scope

Mainnet setup and TWAP are out of scope for now. Multi-source pricing exists
only in the D17 form. The system only recommends; nothing is installed without
the user's confirmation.
