#!/usr/bin/env node
/**
 * Continuous monitor of the AegisFi adapter and its Blend pool on TESTNET.
 *
 *   node scripts/testnet/src/monitor.ts [--interval 60] [--once] [--webhook URL] ...
 *   pnpm monitor          (root; runs until stopped)
 *   pnpm monitor --once   (one poll against the saved state, for cron / Task Scheduler)
 *
 * Each poll reads the same snapshot as `pnpm status`, evaluates it, reads every
 * adapter event since the last poll, and runs `monitorStep` (monitor-core.ts):
 * new and cleared findings, None streaks, sustained deviation from ref_price,
 * parameter changes and events become notifications. They go to stdout, to a
 * JSONL log, and to a webhook if one is set (Slack and Discord both accept the
 * payload). Reads only; signs nothing. The state file keeps what has already
 * been notified, so a restart does not repeat it.
 *
 * Exit codes (--once): 0 nothing open above warning, 1 an alert is open, 2 bad input or the read failed.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, appendFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { StrKey, scValToNative, type rpc } from '@stellar/stellar-sdk';
import {
  DEFAULT_MONITOR_THRESHOLDS,
  MONITOR_STATE_VERSION,
  formatNotification,
  initialState,
  monitorStep,
  openVerdict,
  type AdapterEvent,
  type MonitorState,
  type Notification,
} from './monitor-core.ts';
import { keeperFinding, readHeartbeat } from './heartbeat.ts';
import { sinksFromEnv, type Sink } from './notify.ts';
import { Soroban, testnetSettings } from './soroban.ts';
import { DEFAULT_STATUS_THRESHOLDS, evaluateStatus, type StatusReport, type StatusSnapshot } from './status-checks.ts';
import { readSnapshot, snapshotOptionsFromEnv, stateBackstop, stateGuard, type SnapshotOptions } from './status.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIR = join(HERE, '..', 'deployments');
const DEFAULT_STATE = join(DEFAULT_DIR, 'monitor-state.local.json');
const DEFAULT_LOG = join(DEFAULT_DIR, 'monitor.local.jsonl');
/** First run: read events this far back (≈ 1 h at 5 s per ledger). */
const FIRST_RUN_LOOKBACK_LEDGERS = 720;
const EVENTS_PAGE = 100;
const WEBHOOK_TIMEOUT_MS = 10_000;
/** Discord's content limit; Slack's is larger. */
const WEBHOOK_TEXT_LIMIT = 1_900;

const USAGE = `Usage: node scripts/testnet/src/monitor.ts [options]
  --adapter <C...>     adapter contract (default: AEGIS_ADAPTER_ID)
  --pool <C...>        Blend pool using it (default: AEGIS_POOL_ID; "none" skips the pool)
  --backstop <C...>    backstop holding the pool's LP (default: from the deployment state)
  --interval <secs>    seconds between polls (default: AEGIS_MONITOR_INTERVAL_SECS or 60, minimum 10)
  --once               one poll, then exit (for cron or Task Scheduler)
  --state <file>       state file (default: scripts/testnet/deployments/monitor-state.local.json)
  --log <file>         JSONL notification log (default: scripts/testnet/deployments/monitor.local.jsonl; "none" disables)
  --guard <C...>       pool guard whose events to read (default: AEGIS_POOL_GUARD_ID or the setup state's poolGuard)
  --keeper-heartbeat <file>  watch the keeper's heartbeat file and raise KEEPER_SILENT when it is old or the last round failed
                       (default: AEGIS_KEEPER_HEARTBEAT_FILE; 'none' off). Needs keeper.ts to write the same file
  --keeper-max-silence <secs>  how old the heartbeat may be (default 1800, six default keeper rounds)
  --webhook <url>      POST notifications here (default: AEGIS_MONITOR_WEBHOOK_URL; Slack or Discord incoming webhook)
  --quiet              print only notifications, not the per-poll line
Exit codes (--once): 0 no open alert, 1 an alert is open, 2 bad input or the read failed.`;

export function loadState(file: string, adapter: string, pool: string | null): MonitorState {
  if (!existsSync(file)) return initialState(adapter, pool);
  let s: MonitorState;
  try {
    s = JSON.parse(readFileSync(file, 'utf8')) as MonitorState;
  } catch {
    // A torn or hand-edited file must not crash the monitor on every start:
    // keep it for inspection and begin again (every open finding is reported anew).
    try {
      renameSync(file, `${file}.corrupt`);
    } catch {
      /* best effort */
    }
    return initialState(adapter, pool);
  }
  // A state for another adapter or pool would mark every finding as already seen.
  if (s.version !== MONITOR_STATE_VERSION || s.adapter !== adapter || s.pool !== pool) return initialState(adapter, pool);
  return s;
}

function saveState(file: string, s: MonitorState): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`);
  renameSync(tmp, file);
}

function assetLabel(topic: unknown, snapshot: StatusSnapshot): string {
  if (Array.isArray(topic) && topic[0] === 'Stellar') {
    const id = String(topic[1]);
    return snapshot.adapter.assets.find((a) => a.asset === id)?.label ?? id;
  }
  return 'adapter';
}

/** Adapter (and pool-guard) events after `fromLedger` (exclusive), up to the RPC's latest ledger. */
export async function readEvents(
  server: rpc.Server,
  adapterId: string,
  fromLedger: number | null,
  latest: number,
  snapshot: StatusSnapshot,
  guardId: string | null = null,
): Promise<{ events: AdapterEvent[]; upTo: number }> {
  let start = fromLedger === null ? Math.max(1, latest - FIRST_RUN_LOOKBACK_LEDGERS) : fromLedger + 1;
  if (start > latest) return { events: [], upTo: latest };
  // The guard is the pool's admin: pauses and every admin_call (reserve changes) show up there.
  const filters = [{ type: 'contract' as const, contractIds: guardId ? [adapterId, guardId] : [adapterId] }];
  let res: rpc.Api.GetEventsResponse;
  try {
    res = await server.getEvents({ filters, startLedger: start, limit: EVENTS_PAGE });
  } catch (e) {
    // Out of the RPC's retention (the monitor was off for days): restart near the tip and say so.
    const m = e instanceof Error ? e.message : String(e);
    if (!/startLedger|ledger range|retention/i.test(m)) throw e;
    start = Math.max(1, latest - FIRST_RUN_LOOKBACK_LEDGERS);
    res = await server.getEvents({ filters, startLedger: start, limit: EVENTS_PAGE });
    const gap: AdapterEvent = { ledger: start, txHash: '-', name: 'monitor_event_gap', subject: 'monitor', data: { missed_from: (fromLedger ?? 0) + 1, missed_to: start - 1 } };
    const rest = await drain(server, filters, res, snapshot, guardId);
    return { events: [gap, ...rest.events], upTo: rest.upTo };
  }
  return drain(server, filters, res, snapshot, guardId);
}

async function drain(
  server: rpc.Server,
  filters: rpc.Api.EventFilter[],
  first: rpc.Api.GetEventsResponse,
  snapshot: StatusSnapshot,
  guardId: string | null = null,
): Promise<{ events: AdapterEvent[]; upTo: number }> {
  const events: AdapterEvent[] = [];
  let res = first;
  for (;;) {
    for (const e of res.events) {
      const topics = e.topic.map((t) => scValToNative(t) as unknown);
      const value = scValToNative(e.value) as unknown;
      const fromGuard = guardId !== null && String(e.contractId ?? '') === guardId;
      const data = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : { value };
      // admin_call's second topic is the Blend function's name, not an asset.
      if (fromGuard && topics.length > 1) data['fn_name'] = String(topics[1]);
      events.push({
        ledger: e.ledger,
        txHash: e.txHash,
        name: String(topics[0]),
        subject: fromGuard ? 'pool-guard' : topics.length > 1 ? assetLabel(topics[1], snapshot) : 'adapter',
        data,
        contract: fromGuard ? 'pool-guard' : 'adapter',
      });
    }
    if (res.events.length < EVENTS_PAGE) break;
    res = await server.getEvents({ filters, cursor: res.cursor, limit: EVENTS_PAGE });
  }
  return { events, upTo: res.latestLedger };
}

export async function postWebhook(url: string, notifications: Notification[]): Promise<void> {
  const text = notifications.map(formatNotification).join('\n');
  const short = text.length > WEBHOOK_TEXT_LIMIT ? `${text.slice(0, WEBHOOK_TEXT_LIMIT)}\n… (${notifications.length} notifications, see the log)` : text;
  const body = JSON.stringify({ text: `AegisFi monitor\n${short}`, content: `AegisFi monitor\n${short}` });
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS) });
      if (r.ok) return;
      if (attempt === 2) throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      if (attempt === 2) throw e;
    }
  }
}

interface Options {
  adapterId: string;
  poolId: string | null;
  backstopId: string | null;
  stateFile: string;
  logFile: string | null;
  webhook: string | null;
  /** Telegram and PagerDuty (notify.ts), from the environment. */
  sinks?: Sink[];
  keeperBeat?: { file: string; maxSilenceSecs: number } | null;
  quiet: boolean;
  /** The pool guard (the pool's admin), whose events are read with the adapter's. */
  guardId?: string | null;
  /** Market volume (D12): which markets to read and the Horizon to read them on. */
  markets?: Pick<SnapshotOptions, 'markets' | 'pegMarkets' | 'horizon' | 'navFeed'>;
}

/** Most notifications kept for a webhook that is down. */
const PENDING_WEBHOOK_MAX = 200;

/** One poll: read, step, save, deliver. Returns the state, whether the read worked and whether this poll raised an alert. */
export async function poll(soroban: Soroban, o: Options): Promise<{ state: MonitorState; readOk: boolean; alerted: boolean }> {
  const prev = loadState(o.stateFile, o.adapterId, o.poolId);
  const now = new Date();
  let snapshot: StatusSnapshot | null = null;
  let report: StatusReport | null = null;
  let events: AdapterEvent[] = [];
  let eventLedger: number | null = null;
  let readError: string | null = null;
  try {
    snapshot = await readSnapshot(soroban, o.adapterId, o.poolId, o.backstopId, { ...o.markets, guardId: o.guardId ?? null });
    report = evaluateStatus(snapshot, DEFAULT_STATUS_THRESHOLDS, now);
  } catch (e) {
    readError = e instanceof Error ? e.message.slice(0, 300) : String(e);
    snapshot = null;
    report = null;
  }
  // Events apart: a failed event read must not drop the snapshot, and its
  // cursor stays put so the same ledgers are read again next poll.
  let eventError: string | null = null;
  if (snapshot) {
    try {
      const r = await readEvents(soroban.server, o.adapterId, prev.eventLedger, snapshot.ledger.sequence, snapshot, o.guardId ?? null);
      events = r.events;
      eventLedger = r.upTo;
    } catch (e) {
      eventError = e instanceof Error ? e.message.slice(0, 300) : String(e);
    }
  }
  if (eventError) {
    events = [{ ledger: snapshot?.ledger.sequence ?? 0, txHash: '-', name: 'monitor_events_failing', subject: 'monitor', data: { error: eventError, retry_from: (prev.eventLedger ?? 0) + 1 } }];
  }
  const keeper = o.keeperBeat ? keeperFinding(readHeartbeat(o.keeperBeat.file), now, o.keeperBeat.maxSilenceSecs) : undefined;
  const { state, notifications } = monitorStep(prev, { report, snapshot, events, eventLedger, readError, keeper, now }, DEFAULT_MONITOR_THRESHOLDS);

  for (const n of notifications) process.stdout.write(`${formatNotification(n)}\n`);
  if (o.logFile && notifications.length > 0) {
    mkdirSync(dirname(o.logFile), { recursive: true });
    appendFileSync(o.logFile, notifications.map((n) => JSON.stringify(n)).join('\n') + '\n');
  }
  if (o.webhook) {
    // What the webhook missed earlier goes first; on failure it is kept for the next poll.
    const queue = [...(state.pendingWebhook ?? []), ...notifications];
    if (queue.length > 0) {
      try {
        await postWebhook(o.webhook, queue);
        state.pendingWebhook = [];
      } catch (e) {
        state.pendingWebhook = queue.slice(-PENDING_WEBHOOK_MAX);
        process.stderr.write(`${now.toISOString()} webhook failed (${state.pendingWebhook.length} kept for the next poll): ${e instanceof Error ? e.message : String(e)}\n`);
      }
    }
  }
  for (const sink of o.sinks ?? []) {
    // Each sink keeps its own backlog: one that is down must not make the others repeat.
    const queue = [...(state.pendingSinks?.[sink.name] ?? []), ...notifications];
    if (queue.length === 0) continue;
    try {
      await sink.send(queue);
      if (state.pendingSinks) delete state.pendingSinks[sink.name];
    } catch (e) {
      (state.pendingSinks ??= {})[sink.name] = queue.slice(-PENDING_WEBHOOK_MAX);
      process.stderr.write(`${now.toISOString()} ${sink.name} failed (${Math.min(queue.length, PENDING_WEBHOOK_MAX)} kept for the next poll): ${e instanceof Error ? e.message : String(e)}\n`);
    }
  }
  saveState(o.stateFile, state);
  if (!o.quiet) {
    const open = Object.keys(state.open).length;
    process.stdout.write(
      `${now.toISOString()} poll ${report ? `ledger ${report.ledger.sequence}, ${report.verdict}` : `failed (${readError})`}; open ${open} (${openVerdict(state)}), ${events.length} event(s), ${notifications.length} notification(s)\n`,
    );
  }
  return { state, readOk: report !== null, alerted: notifications.some((n) => n.severity === 'alert' && n.kind !== 'resolved') };
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      adapter: { type: 'string' },
      pool: { type: 'string' },
      backstop: { type: 'string' },
      interval: { type: 'string' },
      once: { type: 'boolean' },
      state: { type: 'string' },
      log: { type: 'string' },
      webhook: { type: 'string' },
      'keeper-heartbeat': { type: 'string' },
      'keeper-max-silence': { type: 'string' },
      guard: { type: 'string' },
      quiet: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const env = process.env;
  const adapterId = values.adapter ?? env['AEGIS_ADAPTER_ID'];
  const poolArg = values.pool ?? env['AEGIS_POOL_ID'] ?? 'none';
  const poolId = poolArg === 'none' ? null : poolArg;
  const backstopId = values.backstop ?? stateBackstop(poolId);
  for (const [name, id] of [['adapter', adapterId], ['pool', poolId], ['backstop', backstopId]] as const) {
    if (id !== null && id !== undefined && !StrKey.isValidContract(id)) {
      process.stderr.write(`--${name} must be a contract address (C...)\n${USAGE}\n`);
      return 2;
    }
  }
  if (!adapterId) {
    process.stderr.write(`No adapter: pass --adapter or set AEGIS_ADAPTER_ID\n${USAGE}\n`);
    return 2;
  }
  const interval = Number(values.interval ?? env['AEGIS_MONITOR_INTERVAL_SECS'] ?? 60);
  if (!Number.isFinite(interval) || interval < 10) {
    process.stderr.write(`--interval must be at least 10 seconds\n${USAGE}\n`);
    return 2;
  }
  const webhook = values.webhook ?? env['AEGIS_MONITOR_WEBHOOK_URL'] ?? null;
  if (webhook && !/^https:\/\//.test(webhook)) {
    process.stderr.write('--webhook must be an https:// URL\n');
    return 2;
  }
  let sinks: Sink[];
  try {
    sinks = sinksFromEnv(env);
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const beatArg = values['keeper-heartbeat'] ?? env['AEGIS_KEEPER_HEARTBEAT_FILE'] ?? 'none';
  const maxSilence = Number(values['keeper-max-silence'] ?? 1_800);
  if (!Number.isFinite(maxSilence) || maxSilence < 60) {
    process.stderr.write('--keeper-max-silence must be at least 60 seconds\n');
    return 2;
  }
  const logArg = values.log ?? DEFAULT_LOG;
  const o: Options = {
    adapterId,
    poolId,
    backstopId,
    stateFile: values.state ?? DEFAULT_STATE,
    logFile: logArg === 'none' ? null : logArg,
    webhook: webhook || null,
    sinks,
    keeperBeat: beatArg === 'none' ? null : { file: beatArg, maxSilenceSecs: maxSilence },
    quiet: values.quiet === true,
    guardId: values.guard ?? env['AEGIS_POOL_GUARD_ID'] ?? stateGuard(poolId),
    markets: snapshotOptionsFromEnv(env, null),
  };
  const soroban = new Soroban(testnetSettings(env));

  if (values.once) {
    const { state, readOk, alerted } = await poll(soroban, o);
    if (!readOk) return 2;
    // An alert-level event (a pause, a pool admin move) is not an open finding: count it too.
    return openVerdict(state) === 'alert' || alerted ? 1 : 0;
  }

  process.stdout.write(`AegisFi monitor: adapter ${adapterId}${poolId ? `, pool ${poolId}` : ''}, every ${interval} s${o.webhook ? ', webhook on' : ''}${(o.sinks ?? []).map((x) => `, ${x.name} on`).join('')}${o.keeperBeat ? ', watching the keeper' : ''}. Ctrl+C to stop.\n`);
  let stop = false;
  process.on('SIGINT', () => {
    stop = true;
  });
  process.on('SIGTERM', () => {
    stop = true;
  });
  while (!stop) {
    const started = Date.now();
    await poll(soroban, o);
    const wait = Math.max(0, interval * 1000 - (Date.now() - started));
    for (let waited = 0; waited < wait && !stop; waited += 500) await new Promise((r) => setTimeout(r, Math.min(500, wait - waited)));
  }
  process.stdout.write('AegisFi monitor stopped.\n');
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`monitor: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(2);
    },
  );
}
