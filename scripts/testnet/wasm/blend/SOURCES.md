# Vendored Blend wasm

Copied unchanged from [blend-capital/blend-utils](https://github.com/blend-capital/blend-utils)
at commit `b05242d` (2025-12-18). License: `LICENSE-blend-utils`.

`setup-pool.ts` checks every file's SHA-256 before use. Each hash equals the
wasm of the matching contract in Blend's shared testnet deployment
(docs/INTERFACES.md §10).

| File | blend-utils path | SHA-256 |
| --- | --- | --- |
| `pool.wasm` | `wasm_v2/pool.wasm` | `a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e` |
| `backstop.wasm` | `wasm_v2/backstop.wasm` | `c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2` |
| `pool_factory.wasm` | `wasm_v2/pool_factory.wasm` | `31328050548831f63d2b72e37bcfd0bb7371b7907135755dbe09ed434d755ca9` |
| `emitter.wasm` | `wasm_v1/emitter.wasm` | `438a5528cff17ede6fe515f095c43c5f15727af17d006971485e52462e7e7b89` |
| `comet.wasm` | `wasm_v1/comet.wasm` | `8abc28913035c07411ed5d134e6bfeab4723d97ddd4d1a22a0605d35c94d1a36` |
| `comet_factory.wasm` | `wasm_v1/comet_factory.wasm` | `bf7adb09076853eb3aa569278754111d86e161e35e7dc6a984ecde2b9d6700ae` |
