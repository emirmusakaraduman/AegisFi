## What and why

## Checks

- [ ] `pnpm typecheck && pnpm lint && pnpm test`
- [ ] `stellar contract build && cargo test --workspace --locked` (if contracts changed)
- [ ] Parity vectors and `pnpm proof` refreshed (if adapter logic changed)
- [ ] `pnpm docs:sync` / `pnpm docs:check` (if addresses or `docs/INTERFACES.md` changed)
- [ ] No secrets, keys or `.env` content in the diff
- [ ] A decision note in `docs/decisions/` (if a D-number is touched)
