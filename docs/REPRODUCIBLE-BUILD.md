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

The wasm holds no host path and no symbols, and the same inputs give the same
bytes in any directory. Windows and Linux used to differ, though: cargo mixes
the `host:` line of `rustc -vV` into every crate's metadata hash, which changes
the symbol hashes and the order in which rustc emits the functions
(`aegis_adapter.wasm` and `mock_oracle.wasm`: same size, 497 and 268 bytes
different). The testnet contracts were built on Windows (host
`x86_64-pc-windows-gnu`), so every other host builds with
`scripts/build/rustc-pin-host.sh` as `RUSTC_WRAPPER`, which reports that host to
cargo and passes everything else through; the compile still targets
`wasm32v1-none`. `node scripts/build/build-wasm.ts` (what `pnpm build:verify`
runs) does this by itself, and the CI and release workflows set the wrapper.
Checked: with it, a Linux build gives the three hashes of the manifest, which are
the ones on testnet.

Not covered: a Windows machine with the `msvc` host (the wrapper is a POSIX
script; `build-wasm.ts` warns). Use the `gnu` host, WSL, or Linux.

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
A Linux hash that differs from the manifest also fails there, which is the point:
it shows an input that is not pinned.

## When a contract changes

1. `pnpm build:manifest` (builds, then rewrites `artifacts/wasm-hashes.json`).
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

Pushing a tag `v*` runs `.github/workflows/release.yml`. It builds on Linux with the pinned
toolchain, runs the tests and `pnpm build:verify`'s check, runs the proof claims and publishes a
GitHub release with `aegis_adapter.wasm`, `pool_guard.wasm`, `mock_oracle.wasm`, `SHA256SUMS`,
`wasm-hashes.json` and `proof.json` (its `commit` and `runUrl` are the tag's). The release
fails, and publishes nothing, if a wasm differs from the manifest.
