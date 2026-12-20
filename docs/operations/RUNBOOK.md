# Operations runbook

For whoever is on call for a guarded pool. `GOVERNANCE.md` is the reference
(roles, delays, one procedure per incident); this page is the order of work:
who hears about what, what to do in the first minutes, and how to keep the
watchers alive. Testnet today; `docs/operations/MAINNET.md` says what changes for mainnet.

## 1. The pieces

| Piece | What it does | Fails how | Who notices |
| --- | --- | --- | --- |
| Keeper (`pnpm keeper`) | `poke`s the stored last good price every round (D15, D16); extends the guard's TTL | stops, loses the network | the monitor (`KEEPER_SILENT`, heartbeat) |
| Monitor (`pnpm monitor`) | reads the chain every minute, raises findings and events | stops, RPC down | a dead man's switch (below); `MONITOR_READ_FAILING` if only the RPC is down |
| Adapter, pool guard | the on-chain bound | never silent (D15) | the monitor |

The keeper signs with a key that can only pay fees (`poke` needs no auth): a
stolen keeper key cannot move a price or a parameter.

**The keeper is not a single point of failure.** `poke` has no `require_auth`,
so any number of operators can run a keeper at once and nobody needs the
admin's permission to do it. Two keepers are harmless: `poke` stores only a
fresh source record newer than the stored one, and the keeper skips an asset
whose stored price is younger than `--refresh`. Run at least two, on different
machines and different keys.

**Server keeper (Docker).** `deploy/keeper/` runs the keeper as one container on any
always-on host (a 1 vCPU / 1 GB VPS is plenty): `Dockerfile` (only the keeper's
packages), `docker-compose.yml` (restart always, read-only filesystem, no
capabilities, 15-minute heartbeat healthcheck) and `cloud-init.yaml` (paste as
user data on a fresh Ubuntu 24.04). Setup, once: create the server, ssh in, put
`KEEPER_SECRET=S...` (a fee-only testnet key of its own, not the backup's or the
workstation's) and optionally `AEGIS_KEEPER_HEARTBEAT_URL=https://...` (its own
check, period 10 min, grace 20 min) in `/opt/aegisfi/deploy/keeper/keeper.env`
(mode 600, git-ignored), then `docker compose -f deploy/keeper/docker-compose.yml
--env-file deploy/keeper/keeper.env up -d --build`. Contract ids come from
`artifacts/deployment.json`; `git pull` and the same command after a redeploy.
The image has not been built in CI: the first build on the server is the test.
Creating the server needs an account and a card: it is the operator's step.

**Local keeper (Windows).** `scripts/ops/windows-keeper-task.ps1` registers the task
"AegisFi Keeper": `keeper.ts --once --mock-feed` every 5 minutes while the user is logged on
(no elevation, no password; `-Remove` uninstalls), key `KEEPER_SECRET` from `.env`,
output in `scripts/testnet/deployments/keeper-task.local.log`, heartbeat in
`keeper-heartbeat.local.json` for the monitor. It runs only while the PC is on: a
workstation keeper, not a server. `--mock-feed` (testnet) keeps the mock oracles' price fresh, because GitHub's feeder cron runs hours apart; the mock admin is the `FEEDER_SECRET` key, which the task reads from `.env` at run time and never stores (`-NoMockFeed` turns it off). For a real one use the systemd unit below on
an always-on host.

**Local monitor (Windows).** `scripts/ops/windows-monitor-task.ps1` registers
"AegisFi Monitor": `monitor.ts --once` every 5 minutes while the user is logged
on (`-Remove` uninstalls). It reads `.env` (`node --env-file`), watches the local
keeper's heartbeat file (`KEEPER_SILENT`), appends findings to
`scripts/testnet/deployments/monitor.local.jsonl` and its own output to
`monitor-task.local.log`, and pops up a Windows notification when an alert is
open. A webhook, Telegram or PagerDuty channel (§2) is not set: put its variable
in `.env` and the next poll uses it. It stops when the PC sleeps, like the local
keeper, and nothing watches the monitor itself (dead man's switch, §3).

**Backup keeper (GitHub Actions).** `.github/workflows/backup-keeper.yml` runs
`keeper.ts --once` on a 10-minute cron. Setup, once:

1. Make a testnet key and fund it (`stellar keys generate`, then friendbot). It
   gets no role anywhere; it only pays fees.
2. Add its secret as the repository secret `BACKUP_KEEPER_SECRET`. A fork does
   the same with its own key.
3. Run the workflow once with "Run workflow" and read the job summary: it lists
   what was poked or skipped.

**GitHub's cron is not a 10-minute clock.** Observed 2026-12-20: the
5-minute `testnet-feeder` cron ran at 05:28, 11:00 and 15:57 UTC, hours
apart, and the backup's cron had not fired once in the first hour (only manual
runs). Plan on a run every few hours at worst, so this workflow is a
last-resort backup, not a keeper: it cannot hold the stored price fresh by
itself, and the D19 standby window (`fallback_secs`, 6 h on testnet) is the
most the price may age. A keeper you run yourself on an always-on host is the
real one. `testnet-feeder` also pokes the adapter on each of its runs. The monitor's `KEEPER_SILENT` watches the primary
keeper's heartbeat file only, so a dead primary still alerts while the backup
covers the gap: treat the alert as "restart the primary", not as an outage.

**Backup keeper heartbeat.** A GitHub runner is gone after each run, so there
is no file for the monitor to read. The backup uses the keeper's own dead man's
switch ping instead: set the optional repository secret
`BACKUP_KEEPER_HEARTBEAT_URL` to an https check URL (Healthchecks, Uptime Kuma
or Better Stack). Set the check's period and grace to the cadence you actually
see in the Actions tab (period 1 day, grace 6 h while GitHub runs the cron every
few hours: the check turns red after about 30 h without a ping, so a dead
backup is found within two days, not within the hour); a 10-minute check would
be red all day. Tighten it only after the Actions tab shows a steadier cadence. The workflow passes it as
`AEGIS_KEEPER_HEARTBEAT_URL`; the keeper pings it after every round and
`<url>/fail` after a failed one, so the switch pages when the backup stops or
fails. Unset, nothing is pinged and the only signal is GitHub's own failed-run
email. Use a different check from the primary's, so each pages on its own.

## 2. Alert routing

The monitor writes every notification to stdout and a JSONL log, and sends it to
each channel whose variable is set. Secrets come from the environment only.

| Channel | Variables | Gets |
| --- | --- | --- |
| Slack or Discord | `AEGIS_MONITOR_WEBHOOK_URL` | everything |
| Telegram | `AEGIS_MONITOR_TELEGRAM_TOKEN`, `AEGIS_MONITOR_TELEGRAM_CHAT` (a chat id or `@channel`) | everything |
| PagerDuty | `AEGIS_MONITOR_PAGERDUTY_KEY` (Events API v2 integration key) | alerts only; a cleared finding resolves its incident |

Suggested split: PagerDuty (pages the on-call) for alerts, Telegram or Slack for
warnings and changes, so a page always means act now. A channel that is down
keeps its own backlog (at most 200 notifications) and gets it at the next poll;
the others are not repeated.

## 3. Keeping the watchers alive

**Keeper heartbeat.** The keeper writes
`scripts/testnet/deployments/keeper-heartbeat.local.json` after every round and,
if `AEGIS_KEEPER_HEARTBEAT_URL` is set (https), pings it (`<url>/fail` after a
failed round): Healthchecks, Uptime Kuma and Better Stack all take that. Point
the monitor at the file with `AEGIS_KEEPER_HEARTBEAT_FILE` (or
`--keeper-heartbeat`); it then raises `KEEPER_SILENT` (GOVERNANCE.md §3.11).
Run both on the same machine, or share the file.

**Monitor dead man's switch.** Nothing inside the monitor can report that the
monitor stopped. Run `pnpm monitor --once` from a scheduler every 5 min and
ping a dead man's switch URL after a successful run
(`pnpm monitor --once && curl -fsS https://hc.example/<uuid>`); the switch pages
when the pings stop. Exit codes: 0 nothing open above a warning, 1 an alert is
open, 2 it could not read.

**As services.**

```text
# systemd (Linux): /etc/systemd/system/aegis-keeper.service
[Service]
EnvironmentFile=/etc/aegisfi/keeper.env
WorkingDirectory=/opt/aegisfi
ExecStart=/usr/bin/pnpm keeper
Restart=always
RestartSec=20
```

On Windows use Task Scheduler "at log-on, restart on failure", or `pm2 start`.
The keeper finishes the round in progress on SIGTERM, so a stop never leaves a
half-sent poke.

## 4. First five minutes of an alert

1. **Read the code, not the summary.** Open the finding's row in the
   GOVERNANCE.md §4 table; it names the procedure.
2. **Is borrowing safe right now?** If the answer is not an obvious yes, the
   guardian pauses new borrowing (`pause_borrowing`, no timelock, repay,
   withdraw and liquidation keep working). Pausing is cheap; a missed pump is
   not.
3. **Look before you touch.** `pnpm status` prints what the monitor saw:
   source price, adapter answer, stored price, NAV, queues.
4. **Queued change you did not queue** (`QUEUED_*`, `POOL_ADMIN_QUEUED`,
   `PENDING_ADMIN`): cancel it (guardian or admin), then treat it as a key
   compromise (§3.4).
5. **Write it down** in the incident log: time, code, what you saw, what you
   did. The JSONL log has the notifications.

| Code | First action |
| --- | --- |
| `NONE_STREAK`, `ADAPTER_PRICE_NONE`, `SOURCE_*` | source outage: §3.6 |
| `PRICE_ABOVE_BAND`, `ABOVE_HARD_BAND`, `NEAR_CAP` | possible push: pause, §3.3 |
| `SUDDEN_DROP`, `DROP_ON_THIN_VOLUME`, `PRICE_UNCONFIRMED` | §3.8, §3.9 |
| `FIXED_PEG_BREAK`, `FIXED_PEG_DRIFT` | USDC: §3.7 |
| `RESERVE_OVER_LIMIT`, `RESERVE_NO_LIMIT` | §3.10 |
| `KEEPER_SILENT` | §3.11 |
| `MONITOR_READ_FAILING` | RPC or network; the monitor itself is fine, the chain is unread: check RPC_URL, try another RPC, do not assume the pool is fine |

## 5. Keys

- **Admin** is the 2-of-3 multisig (`multisig-admin.ts`); the guardian is a
  separate key that can only cancel and pause; the ref updater only steps the
  reference price within its limits (D13); the keeper only pays fees. Each is a
  different key on purpose.
- **Keeper key outside `.env`.** Set `KEEPER_SIGNER_COMMAND` (a command, no
  shell) and `KEEPER_PUBLIC_KEY` instead of `KEEPER_SECRET`. The keeper writes
  the transaction hash (64 hex characters) to the command's stdin and expects the
  Ed25519 signature (128 hex or base64) on stdout; it checks the signature
  against the public key before sending. Both variables or neither: one alone is
  an error, never a fallback to a hot key. The same `Signer` interface
  (`scripts/testnet/src/signer.ts`) is what the deploy and setup scripts take.
- **Rotation and compromise:** §3.4, §3.5.

## 6. Drills

Quarterly, on testnet, written down with the date and who did it:

1. Stop the keeper; confirm `KEEPER_SILENT` reaches PagerDuty within
   `--keeper-max-silence` and clears after a restart.
2. Stop the monitor; confirm the dead man's switch pages.
3. Write a pumped price to the mock oracle (×100): confirm `PRICE_ABOVE_BAND`
   pages, the guardian can pause, and `pnpm status` shows the bound holding.
4. Queue a config change and cancel it as the guardian; confirm both events
   arrive.
5. Take the primary RPC away; confirm `MONITOR_READ_FAILING` after three polls.
6. Rotate the keeper key.
