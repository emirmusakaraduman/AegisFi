# Reproducible build

Anyone can check that the contracts on testnet are the ones in this repository:
build the sources, hash the wasm, compare with the chain.

## What is pinned

| Input | Where |
| --- | --- |
| Rust 1.100.1, target `wasm32v1-none` | `rust-toolchain.toml` |
| Dependencies (exact versions and checksums) | `Cargo.lock`, built with `--locked` in CI |
| stellar-cli 30.0.1 (`soroban-sdk 30` refuses a plain `cargo build`) | `.github/workflows/ci.yml`, SHA-256 checked |
| Release profile (`opt-level = "z"`, `lto`, `panic = "abort"`, `strip = "symbols"`) | root `Cargo.toml` |
| The expected hashes | `artifacts/wasm-hashes.json` |

The wasm holds no host path and no symbols, so the same inputs give the same
bytes on one operating system, in any directory. Checked: a clean build in
another target directory on Windows gave identical hashes, and a Linux build
(WSL clone and the CI runner, different paths) gave identical hashes too.

**It is not the same on Windows and Linux.** `aegis_adapter.wasm` and
`mock_oracle.wasm` have the same size on both and differ in 497 and 268 bytes,
all in the order of the functions (type indices in the function section and the
calls to them); `pool_guard.wasm` is identical on both. The cause is not found
(it is not a host path: none is in the wasm). So `artifacts/wasm-hashes.json`
holds two records: `wasm`, the Windows build, which is what is deployed on
testnet and what `artifacts/deployment.json` carries, and `wasmLinux`, the Linux
build. Each platform is checked against its own record. A Linux build does **not**
reproduce the bytes on chain, and that is not yet shown to be harmless: until the
contracts are redeployed from a Linux build (or the difference is removed), the
claim "anyone can rebuild and get the deployed hash" holds on Windows only.

## Check it yourself

```
pnpm build:verify
```

This runs `stellar contract build`, hashes `aegis_adapter.wasm`,
`pool_guard.wasm` and `mock_oracle.wasm`, and fails if a hash differs from
`artifacts/wasm-hashes.json`, if `Cargo.lock` or the Rust channel changed since
the manifest was written, or if the manifest differs from the contract hashes in
`artifacts/deployment.json`.

To compare with what is on chain, not just with the record:

```
stellar contract fetch --id <contract id> --network testnet --out-file x.wasm
sha256sum x.wasm
```

The contract ids are in `artifacts/deployment.json` and the README table.

## What CI does

The `contracts` job builds the wasm on Linux and runs
`node scripts/build/wasm-hashes.ts --check`. A pull request that changes a
contract's source (or `Cargo.lock`) without refreshing the manifest fails there.
On Linux it compares with the `wasmLinux` record, so a change that is not
pinned (toolchain, dependency, source) still fails there. It does not compare
with the deployed bytes: see above.

## When a contract changes

1. `pnpm build:manifest` on Windows (builds, then rewrites the `wasm` record of
   `artifacts/wasm-hashes.json`), and the same on Linux (WSL works) for `wasmLinux`:
   it only rewrites the record of the platform it runs on.
2. Redeploy (steps in `CLAUDE.md`), then update `artifacts/deployment.json`.
3. `pnpm build:verify` must pass: manifest, build and deployment record agree.

## Not covered yet

- The wasm has no `contractmeta` pointing at the repository or commit. Adding it
  changes the wasm, so it goes in with the next contract change and redeploy.
- Hashes are not signed and there is no tagged release. Both come with the first
  release (a tag, the manifest as a release asset).
- The check runs the CI image's toolchain, not a container image pinned by
  digest. A container build (so the build does not depend on the host's rustup)
  is a possible next step.

## Releases

Pushing a tag `v*` runs `.github/workflows/release.yml`. The tag must be on `main`, the full CI
workflow must pass on it, and the publish step waits for the owner's approval (the `release`
environment). Then it builds on Linux with the pinned
toolchain, runs the tests and `pnpm build:verify`'s check, runs the proof claims and publishes a
GitHub release with `aegis_adapter.wasm`, `pool_guard.wasm`, `mock_oracle.wasm`, `SHA256SUMS`,
`wasm-hashes.json` and `proof.json` (its `commit` and `runUrl` are the tag's). The release
fails, and publishes nothing, if a wasm differs from the manifest.
