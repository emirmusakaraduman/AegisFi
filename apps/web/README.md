# @aegisfi/web

Next.js 16 + Freighter. Four screens, one flow:

| # | Screen | What it does | Source |
| --- | --- | --- | --- |
| 1 | Token | Analyze a Stellar asset (mainnet read-only or testnet) or load the saved USTRY card; shows issuer powers, red lines, bid depth, findings | `@aegisfi/analyzer` |
| 2 | Parameters | Recommended Blend + adapter values, each with its reason; every value is editable and re-checked server-side with the contracts' own limits; shows B_max | `@aegisfi/risk-engine` |
| 3 | Stress test | Phase 5 scenarios with your edited values; YieldBlox replay (1,000,196.70 vs 0 vs 11,140.97 USDC); every chart has a table view | `@aegisfi/simulator` |
| 4 | Deploy | Deploys a Blend v2 pool on testnet with the AegisFi adapter as oracle; each step is signed in the wallet | `@aegisfi/testnet` |

A second tab, **Scan an existing Blend pool**, scores a pool already on chain
(read-only, nothing signed): oracle prices and their age, what a k× pump of
each collateral's oracle price could borrow and what it would cost, supply
caps and the pool's backstop (`@aegisfi/risk-engine` `runPoolScan`,
`/api/scan-pool`). Named mainnet pools: YieldBloxV2, FixedV2; any pool
address also works. "Use the saved mainnet scan" works offline.

A separate page, **`/guard` (Admin handover)**, reads the guarded pool's pool-guard from
`artifacts/deployment.json`: admin, guardian, a queued pool admin move with its ETA and
whether it can be applied, cancelled or has expired (D16). The wallet signs only the steps
that are not the multisig's: `apply_pool_admin`, `cancel_pool_admin`, the pool's and the
guard's `accept_admin`. Queuing a move stays with the 2-of-3 multisig
(`/api/guard`, `/api/guard/prepare`; the relay is `/api/setup/submit`).

**Language in the URL.** English is at `/…`, Turkish at `/tr/…`. `proxy.ts` rewrites `/tr/x` to `/x`
(the address bar keeps `/tr/x`) and tells the page the language in the `x-lang` header; the switch in the
nav changes the URL without a reload. Internal links go through `components/A.tsx`, which keeps the
language. Code that compares paths must strip the prefix (`splitLang`), because the server sees the
rewritten path and the browser the address bar.

**Content-Security-Policy with a nonce.** `proxy.ts` makes a nonce per request: scripts run only with it
(`'strict-dynamic'`), style elements need it too; only `style=` attributes stay inline. Because the
nonce is per request, every page renders per request (nothing is static). `/api` answers get
`default-src 'none'`. Deploying to Vercel: `apps/web/vercel.json` (Root Directory `apps/web`, with source
files outside the root directory enabled, as `outputFileTracingIncludes` needs).

The browser never sees a secret key. The server builds and simulates each
transaction and returns the XDR. The wallet signs it, and the server relays the
signed XDR to testnet. Parameters are always recomputed on the server from the
card; a report sent by the browser is never trusted.

## Run

```sh
corepack pnpm install
corepack pnpm --filter @aegisfi/web dev      # builds the workspace packages first (predev), then http://127.0.0.1:3000
```

Without pnpm on `PATH`, build the packages yourself (`corepack pnpm -r --filter "@aegisfi/web^..." run build`) and then
run `node apps/web/node_modules/next/dist/bin/next dev apps/web --hostname 127.0.0.1 --port 3000`.
The repo also has a `.claude/launch.json` entry named `aegisfi-web` that runs this command.

Screen 4 reads the Phase 4 stack (`scripts/testnet/deployments/testnet.local.json`) and the root `.env`, so run
`scripts/testnet` (Phase 4) first.

```sh
corepack pnpm --filter @aegisfi/web test       # vitest (server logic)
corepack pnpm --filter @aegisfi/web typecheck
corepack pnpm --filter @aegisfi/web build      # next build
```

## Screen 4 steps

| Step | Signed by | Call |
| --- | --- | --- |
| fund | friendbot | testnet XLM for the wallet |
| deploy | wallet | `pool_factory.deploy(admin = wallet, oracle = adapter, …)` |
| queue-usdc, set-usdc | wallet | `pool.queue_set_reserve` / `set_reserve` (USDC, risk-engine config) |
| queue-rwa, set-rwa | wallet | same for the RWA (`l_factor = 0`) |
| fund-lp | **service** | admin mints BLND/USDC, the whale joins the comet pool and sends 50,001 LP to the wallet |
| deposit | wallet | `backstop.deposit(wallet, pool, 50,001 LP)` |
| authorize | **service** | RWA issuer `set_authorized(pool, true)`, only after checking `factory.is_pool` and that the pool's oracle is the adapter |
| activate | wallet | `pool.set_status(0)` |

The reserves are set while the pool is in status 6, so the 7-day timelock does
not apply. Progress is kept in `localStorage` per wallet **and plan** (a hash of
the exact values), so a reload resumes the setup and a parameter change starts
a new pool. The deploy's salt is derived from the wallet and the plan: a retry
cannot create a second pool, and **Find my pool** recovers a pool whose deploy
went through but whose answer the page lost (wallet history on Horizon, the
deploy's return value from RPC, checked with `is_pool`).
At the end the page reads the pool back from the chain: status, oracle, reserves,
admin and `is_pool`.

The adapter's own config (cap, bands, window, max age, ref price, ref step) is
**not** changed by this screen. It belongs to the adapter's 2-of-3 multisig
admin, and a configured asset changes only after a 7-day queue (D10). If the
values from screen 2 differ from the adapter's config on chain, screen 4 says so.

Screen 2 asks for the issuer's NAV (it becomes `ref_price`) and the pool's
backstop in USD; without them the risk engine answers `NEEDS_INPUT` for a
NAV-backed token whose issuer can freeze or claw back.

## Environment flags (root `.env`, all local only)

| Variable | Effect |
| --- | --- |
| `AEGIS_WEB_TESTNET_SERVICES=1` | Turns on the two service steps (`fund-lp`, `authorize`). They sign with the project's admin/issuer keys from `.env`, so they only answer requests to localhost. |
| `AEGIS_WEB_ALLOWED_HOSTS` | Extra `Host` names the API accepts (comma-separated). By default only loopback names are; any other Host gets 421, which stops DNS rebinding. |
| `AEGIS_WEB_DEV_SIGNER=1` + `WEB_DEV_SIGNER_SECRET` | A "local test signer" wallet in place of Freighter, for demos and browsers without the extension. It signs only transactions whose source is its own account, only on testnet, never in production (`NODE_ENV=production`), and only for localhost. |

Without these flags, screen 4 still prepares and relays wallet steps. The two
service steps are then shown as things the stack's operators must do.

## Security

- **Loopback only.** The server binds `127.0.0.1`, so the LAN cannot reach it.
- **Same-origin JSON.** Every POST must be `application/json` and come from
  the same origin, so another site's page cannot drive the local services (CSRF).
- **No open relay.** `/api/setup/submit` and the test signer accept only
  transactions this server prepared.
- **CSP.** The page talks only to its own origin.

Details: docs/INTERFACES.md §19.6.

## Freighter

`@stellar/varial-sdk` 7.0.0 (formerly freighter-api): `isConnected`, `requestAccess`, `getNetworkDetails`
(the network must be **Testnet**), and `signTransaction(xdr, { networkPassphrase, address })`.

### Automated end-to-end test

```sh
corepack pnpm --filter @aegisfi/web e2e:freighter    # needs the dev server on 127.0.0.1:3000 and Google Chrome
```

[`e2e/freighter.e2e.ts`](e2e/freighter.e2e.ts) drives the real UI in the
installed Chrome (Playwright, `channel: 'chrome'`) through screens 1 → 4.

The Freighter extension talks to a page only through `window.postMessage`:
`FREIGHTER_EXTERNAL_MSG_REQUEST` goes out, and `FREIGHTER_EXTERNAL_MSG_RESPONSE`
with `messagedId` comes back. The test replaces only the extension, with a fake
that speaks this protocol and signs in Node with a fresh testnet key. The app's
`components/wallet.ts` and varial-sdk run unchanged. The fake is tied to
varial-sdk 7.0.0: the test stops if a different version is installed.

What it checks:

1. Freighter not installed: the app shows a clear message.
2. Freighter on mainnet: the app refuses before building any transaction.
3. Start stays disabled until the approval box is ticked.
4. The user rejects the first signature: the step shows the rejection, and
   nothing is signed.
5. "Continue setup" runs all 10 steps, with 7 signatures. Every signing
   request names testnet and the connected account.
6. Read back from the chain, not through the app: the pool's admin is the
   Freighter account, its oracle is the AegisFi adapter, and its status is 0.

### Real extension (manual, about 2 minutes)

The automated test cannot cover the extension's own windows. Unlocking needs
your password, and the extension's popups cannot be scripted. Check them once
by hand:

1. In Chrome with Freighter, switch the network to **Testnet** and open
   http://127.0.0.1:3000.
2. Go to screen 4 ("Use the saved USTRY card" makes it quick) and click
   **Connect Freighter**. Freighter asks for access; allow it.
3. Tick the approval box and click **Start setup**. Freighter opens 7 signing
   windows: deploy, 2 × USDC reserve, 2 × RWA reserve, deposit, activate.
   Each one should show a testnet contract call from your account.
4. At the end the "On chain" table should read: oracle = AegisFi adapter,
   status 0.
