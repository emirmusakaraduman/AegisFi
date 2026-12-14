/**
 * Continuous monitoring of an AegisFi adapter and its Blend pool: the pure part.
 *
 * `pnpm status` (status-checks.ts) judges one snapshot. The monitor adds what a
 * single snapshot cannot see:
 *   - state across polls: a finding that appears or clears is notified once, and
 *     an open alert is repeated every `remindSecs`;
 *   - how long the adapter has returned `None` (`NONE_STREAK`), and how long the
 *     source has sat away from `ref_price` (`SUSTAINED_DEVIATION`);
 *   - parameter changes between polls (adapter config, ref_price, admin,
 *     guardian, source, pool status, oracle, reserve parameters);
 *   - every adapter event since the last poll (queue / apply / cancel, ref
 *     steps, admin handover, prices outside the band), so a change that is queued and cancelled
 *     between two polls is still seen;
 *   - its own read failures (`MONITOR_READ_FAILING`).
 * The CLI (monitor.ts) reads the chain, calls `monitorStep`, saves the state and
 * delivers the notifications.
 */
import type { AdapterConfigView, Severity, StatusFinding, StatusReport, StatusSnapshot } from './status-checks.ts';

export const MONITOR_STATE_VERSION = 1;

export interface MonitorThresholds {
  /** Repeat an open alert this often (s). */
  remindSecs: number;
  /** `None` for this long (s): NONE_STREAK alert (a single poll is already an ADAPTER_PRICE_NONE alert). */
  noneStreakSecs: number;
  /** |source − ref| above `cap_bps` for this long (s): SUSTAINED_DEVIATION warning. */
  deviationSustainSecs: number;
  /** This many failed reads in a row: MONITOR_READ_FAILING alert. */
  readFailuresAlert: number;
  /** The adapter answers the cap (source above it) for this long (s): CAPPED_STREAK warning. */
  cappedStreakSecs: number;
}

export const DEFAULT_MONITOR_THRESHOLDS: MonitorThresholds = {
  remindSecs: 6 * 3600,
  noneStreakSecs: 15 * 60,
  deviationSustainSecs: 3600,
  readFailuresAlert: 3,
  cappedStreakSecs: 15 * 60,
};

export type NotificationKind = 'opened' | 'reminder' | 'resolved' | 'change' | 'event' | 'monitor';

export interface Notification {
  kind: NotificationKind;
  severity: Severity;
  code: string;
  subject: string;
  message: string;
  /** Wall-clock time of the poll (ISO). */
  at: string;
  /** Ledger of the poll, or of the event. */
  ledger: number | null;
}

/** The parts of a snapshot whose change is worth a notification. */
export interface WatchedValues {
  admin: string;
  pendingAdmin: string | null;
  guardian: string;
  source: string;
  /** D13/D16: who may move ref prices, and a queued replacement. Absent in older states. */
  refUpdater?: string | null;
  queuedRefUpdater?: string | null;
  assets: Record<string, { label: string; config: Record<keyof AdapterConfigView, string> | null }>;
  pool: { id: string; status: number; oracle: string; reserves: Record<string, { label: string; cFactor: number; lFactor: number; supplyCap: string; enabled: boolean }> } | null;
}

export interface MonitorState {
  version: typeof MONITOR_STATE_VERSION;
  adapter: string;
  pool: string | null;
  /** Last ledger whose events were read. */
  eventLedger: number | null;
  /** Open findings (warning or alert), keyed by `code|subject`. */
  open: Record<string, { severity: Severity; since: string; lastNotified: string; message: string }>;
  /** Per asset: wall-clock second since which the adapter returned None. */
  noneSince: Record<string, number>;
  /** Per asset: second since which |deviation| > cap_bps. */
  deviationSince: Record<string, number>;
  readFailures: number;
  lastRead: string | null;
  watched: WatchedValues | null;
  /** Per asset: wall-clock second of the last `price_below_band` notification (D14, at most hourly). */
  belowBandNotified?: Record<string, number>;
  /** Per asset: wall-clock second of the last `price_above_band` notification (D15, at most hourly). */
  aboveBandNotified?: Record<string, number>;
  /** Per asset: wall-clock second of the last `price_unconfirmed` notification (D17, at most hourly). */
  unconfirmedNotified?: Record<string, number>;
  /** Per asset: wall-clock second of the last `price_standby` notification (D19, at most hourly). */
  standbyNotified?: Record<string, number>;
  /** Per asset: second since which the source sat above the cap (the adapter answers the cap). */
  cappedSince?: Record<string, number>;
  /** Notifications a webhook could not take yet; sent first on the next poll. */
  pendingWebhook?: Notification[];
  /** Per sink (telegram, pagerduty): notifications it could not take yet. */
  pendingSinks?: Record<string, Notification[]>;
}

export function initialState(adapter: string, pool: string | null): MonitorState {
  return { version: MONITOR_STATE_VERSION, adapter, pool, eventLedger: null, open: {}, noneSince: {}, deviationSince: {}, readFailures: 0, lastRead: null, watched: null };
}

/** A decoded adapter or pool-guard event: name is the first topic (the struct name in snake_case). */
export interface AdapterEvent {
  ledger: number;
  txHash: string;
  name: string;
  /** Asset label, when the event has an asset topic; 'pool-guard' for the guard's events. */
  subject: string;
  data: Record<string, unknown>;
  /** Which contract emitted it (absent = the adapter). */
  contract?: 'adapter' | 'pool-guard';
}

const SEVERITY_RANK: Record<Severity, number> = { info: 0, warning: 1, alert: 2 };

export function watchedValues(s: StatusSnapshot): WatchedValues {
  const assets: WatchedValues['assets'] = {};
  for (const a of s.adapter.assets) {
    assets[a.asset] = {
      label: a.label,
      config: a.config ? (Object.fromEntries(Object.entries(a.config).map(([k, v]) => [k, v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v)])) as Record<keyof AdapterConfigView, string>) : null,
    };
  }
  let pool: WatchedValues['pool'] = null;
  if (s.pool) {
    const reserves: NonNullable<WatchedValues['pool']>['reserves'] = {};
    for (const r of s.pool.reserves) reserves[r.asset] = { label: r.label, cFactor: r.cFactor, lFactor: r.lFactor, supplyCap: r.supplyCap.toString(), enabled: r.enabled };
    pool = { id: s.pool.id, status: s.pool.status, oracle: s.pool.oracle, reserves };
  }
  const w: WatchedValues = { admin: s.adapter.admin, pendingAdmin: s.adapter.pendingAdmin, guardian: s.adapter.guardian, source: s.adapter.source, assets, pool };
  if (s.adapter.refUpdater !== undefined) w.refUpdater = s.adapter.refUpdater;
  if (s.adapter.queuedRefUpdater !== undefined) w.queuedRefUpdater = s.adapter.queuedRefUpdater?.address ?? null;
  return w;
}

/** Parameter changes between two polls; every one is a warning (an admin acted). */
export function diffWatched(prev: WatchedValues, next: WatchedValues): { subject: string; code: string; message: string }[] {
  const out: { subject: string; code: string; message: string }[] = [];
  const add = (subject: string, code: string, message: string) => out.push({ subject, code, message });
  for (const k of ['admin', 'pendingAdmin', 'guardian', 'source', 'refUpdater', 'queuedRefUpdater'] as const) {
    if (prev[k] === undefined || next[k] === undefined) continue;
    if (prev[k] !== next[k]) add('adapter', `${k.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}_CHANGED`, `Adapter ${k}: ${prev[k] ?? '(none)'} → ${next[k] ?? '(none)'}.`);
  }
  const ids = new Set([...Object.keys(prev.assets), ...Object.keys(next.assets)]);
  for (const id of ids) {
    const a = prev.assets[id];
    const b = next.assets[id];
    const label = b?.label ?? a?.label ?? id;
    if (!a || !a.config) {
      if (b?.config) add(label, 'ASSET_CONFIG_ADDED', `Adapter config added for ${id} (mode ${b.config.mode}, ref_price ${b.config.ref_price}).`);
      continue;
    }
    if (!b || !b.config) {
      add(label, 'ASSET_CONFIG_REMOVED', `Adapter config for ${id} is gone: lastprice now returns None (D3).`);
      continue;
    }
    const fields = (Object.keys(a.config) as (keyof AdapterConfigView)[]).filter((f) => a.config![f] !== b.config![f]);
    const refOnly = fields.length === 1 && fields[0] === 'ref_price';
    if (fields.length > 0) {
      add(label, refOnly ? 'REF_PRICE_CHANGED' : 'ASSET_CONFIG_CHANGED', `Adapter config: ${fields.map((f) => `${f} ${a.config![f]} → ${b.config![f]}`).join(', ')}.`);
    }
  }
  const pa = prev.pool;
  const pb = next.pool;
  if (pa && pb && pa.id === pb.id) {
    if (pa.status !== pb.status) add('pool', 'POOL_STATUS_CHANGED', `Pool status ${pa.status} → ${pb.status}.`);
    if (pa.oracle !== pb.oracle) add('pool', 'POOL_ORACLE_CHANGED', `Pool oracle ${pa.oracle} → ${pb.oracle}.`);
    const rids = new Set([...Object.keys(pa.reserves), ...Object.keys(pb.reserves)]);
    for (const id of rids) {
      const x = pa.reserves[id];
      const y = pb.reserves[id];
      const label = y?.label ?? x?.label ?? id;
      if (!x || !y) {
        add(label, y ? 'RESERVE_ADDED' : 'RESERVE_REMOVED', `Pool reserve ${id} ${y ? 'added' : 'removed'}.`);
        continue;
      }
      const fields = (['cFactor', 'lFactor', 'supplyCap', 'enabled'] as const).filter((f) => String(x[f]) !== String(y[f]));
      if (fields.length > 0) add(label, 'RESERVE_CHANGED', `Pool reserve: ${fields.map((f) => `${f} ${String(x[f])} → ${String(y[f])}`).join(', ')}.`);
    }
  }
  return out;
}

/** Hourly at most: a crash (or a pump) makes every Blend call emit `price_below_band` (`price_above_band`). */
export const BELOW_BAND_NOTIFY_SECS = 3_600;

/** Severity of an adapter event: who may act on it, and how urgent it is. */
export function eventSeverity(name: string): Severity {
  // borrowing_paused: the pool guard put the pool on ice (D15). pool_admin_*: the
  // pool's admin is moving (7-day queue, D16). ref_updater_revoked: someone pulled the key.
  // D17: nav_switched_off (the hold is off), nav_oracle_set (another NAV feed).
  if (/borrowing_paused|admin_proposed|admin_set|source_oracle_set|guardian_set|ref_updater_set|ref_updater_revoked|price_above_band|pool_admin_queued|pool_admin_proposed|nav_switched_off|nav_oracle_set/.test(name)) return 'alert';
  if (/monitor_event_gap|monitor_events_failing/.test(name)) return 'warning';
  if (/queued|asset_config_applied|asset_config_set|ref_price_set|cancelled|price_below_band|admin_call/.test(name)) return 'warning';
  // price_capped: a clamp to the cap; one is normal, a streak is CAPPED_STREAK.
  return 'info';
}

/** Blend pool functions behind the guard's admin_call that raise B_max or change reserves. */
const RESERVE_CALLS = new Set(['queue_set_reserve', 'set_reserve', 'update_pool']);

const keyOf = (f: { code: string; subject: string }) => `${f.code}|${f.subject}`;

export interface StepInput {
  /** null when the read failed. */
  report: StatusReport | null;
  snapshot: StatusSnapshot | null;
  events: AdapterEvent[];
  /** Ledger up to which events were read (inclusive). */
  eventLedger: number | null;
  readError?: string | null;
  /** The keeper heartbeat's finding (heartbeat.ts keeperFinding); undefined when no keeper is watched. */
  keeper?: StatusFinding | null | undefined;
  now: Date;
}

export function monitorStep(prev: MonitorState, input: StepInput, t: MonitorThresholds = DEFAULT_MONITOR_THRESHOLDS): { state: MonitorState; notifications: Notification[] } {
  const at = input.now.toISOString();
  const nowSecs = Math.floor(input.now.getTime() / 1000);
  const state: MonitorState = structuredClone(prev);
  const out: Notification[] = [];
  const ledger = input.report?.ledger.sequence ?? null;
  const notify = (n: Omit<Notification, 'at' | 'ledger'> & { ledger?: number | null }) => out.push({ at, ledger: n.ledger ?? ledger, ...n });

  // --- Read failures -----------------------------------------------------------------
  if (!input.report || !input.snapshot) {
    state.readFailures += 1;
    const k = 'MONITOR_READ_FAILING|monitor';
    if (state.readFailures >= t.readFailuresAlert && !state.open[k]) {
      const message = `${state.readFailures} reads in a row failed (last: ${input.readError ?? 'unknown'}). Nothing about the adapter or pool is known until a read succeeds.`;
      state.open[k] = { severity: 'alert', since: at, lastNotified: at, message };
      notify({ kind: 'monitor', severity: 'alert', code: 'MONITOR_READ_FAILING', subject: 'monitor', message });
    }
    return { state, notifications: out };
  }
  if (state.open['MONITOR_READ_FAILING|monitor']) {
    delete state.open['MONITOR_READ_FAILING|monitor'];
    notify({ kind: 'resolved', severity: 'info', code: 'MONITOR_READ_FAILING', subject: 'monitor', message: `Reads work again after ${state.readFailures} failures.` });
  }
  state.readFailures = 0;
  state.lastRead = at;

  // --- Derived findings over time ------------------------------------------------------
  const derived: StatusFinding[] = [];
  if (input.keeper) derived.push(input.keeper);
  const cfgs = new Map(input.snapshot.adapter.assets.map((a) => [a.asset, a.config]));
  for (const a of input.report.assets) {
    if (a.mode === null) continue;
    if (a.adapterPrice === null) {
      const since = (state.noneSince[a.asset] ??= nowSecs);
      if (nowSecs - since >= t.noneStreakSecs) {
        derived.push({
          code: 'NONE_STREAK',
          severity: 'alert',
          subject: a.label,
          message: `The adapter has returned None for ${Math.round((nowSecs - since) / 60)} min: borrowing, collateral withdrawal and liquidations of ${a.label} are all reverting. The adapter only does this for a missing, stale or non-positive source price (D15: never above the band): fix the source.`,
        });
      }
    } else {
      delete state.noneSince[a.asset];
    }
    const cfg = cfgs.get(a.asset);
    const input0 = input.snapshot.adapter.assets.find((x) => x.asset === a.asset);
    state.cappedSince ??= {};
    if (cfg && cfg.mode === 'Guarded' && a.state === 'clamped') {
      const since = (state.cappedSince[a.asset] ??= nowSecs);
      if (nowSecs - since >= t.cappedStreakSecs) {
        derived.push({
          code: 'CAPPED_STREAK',
          severity: 'warning',
          subject: a.label,
          message: `The source has sat above the cap for ${Math.round((nowSecs - since) / 60)} min, so Blend sees the cap. A borrower whose fair price is lower cannot be liquidated at it. If the NAV rose, step ref_price; if not, the source is being held up (simulator hold-in-band).`,
        });
      }
    } else {
      delete state.cappedSince[a.asset];
    }
    const good = input0?.lastGood;
    if (cfg && cfg.mode === 'Guarded' && good) {
      const capPrice = (cfg.ref_price * BigInt(10_000 + cfg.cap_bps)) / 10_000n;
      if (good.price > capPrice) {
        derived.push({
          code: 'STORED_ABOVE_CAP',
          severity: 'alert',
          subject: a.label,
          message: `The stored last good price ${good.price} is above the cap ${capPrice}. Since D16 poke stores at most the cap: this adapter runs an older wasm. Above the hard band it would answer that price.`,
        });
      }
      const src = input0?.sourcePrice;
      const floor = cfg.low_band_bps < 10_000 ? (cfg.ref_price * BigInt(10_000 - cfg.low_band_bps)) / 10_000n : 0n;
      const above = src && src.price * 10_000n > cfg.ref_price * BigInt(10_000 + cfg.hard_band_bps);
      if (above && good.price < floor) {
        derived.push({
          code: 'DIP_PINNED',
          severity: 'alert',
          subject: a.label,
          message: `The source is above the hard band while the stored last good price ${good.price} is below the low band ${floor}: a dip stored and then pinned by a pump. Since D16 the adapter answers it only for window_secs, then the low band; check which wasm runs and consider stopping new borrowing.`,
        });
      }
    }
    if (cfg && cfg.mode === 'Guarded' && a.deviationBps !== null && Math.abs(a.deviationBps) > cfg.cap_bps) {
      const since = (state.deviationSince[a.asset] ??= nowSecs);
      if (nowSecs - since >= t.deviationSustainSecs) {
        derived.push({
          code: 'SUSTAINED_DEVIATION',
          severity: 'warning',
          subject: a.label,
          message: `The source has been ${a.deviationBps > 0 ? '+' : ''}${a.deviationBps} bps from ref_price (beyond the ${cfg.cap_bps} bps cap) for ${Math.round((nowSecs - since) / 60)} min. Either the NAV moved and ref_price is behind (step it, GOVERNANCE.md §3.1), or the source is being pushed.`,
        });
      }
    } else {
      delete state.deviationSince[a.asset];
    }
  }

  // --- Open / remind / resolve ---------------------------------------------------------
  const current = [...input.report.findings, ...derived].filter((f) => SEVERITY_RANK[f.severity] >= SEVERITY_RANK.warning);
  const seen = new Set<string>();
  for (const f of current) {
    const k = keyOf(f);
    if (seen.has(k)) continue;
    seen.add(k);
    const open = state.open[k];
    if (!open) {
      state.open[k] = { severity: f.severity, since: at, lastNotified: at, message: f.message };
      notify({ kind: 'opened', severity: f.severity, code: f.code, subject: f.subject, message: f.message });
    } else if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[open.severity]) {
      state.open[k] = { ...open, severity: f.severity, lastNotified: at, message: f.message };
      notify({ kind: 'opened', severity: f.severity, code: f.code, subject: f.subject, message: `Escalated to ${f.severity}: ${f.message}` });
    } else {
      open.message = f.message;
      open.severity = f.severity;
      if (f.severity === 'alert' && nowSecs - Date.parse(open.lastNotified) / 1000 >= t.remindSecs) {
        open.lastNotified = at;
        notify({ kind: 'reminder', severity: 'alert', code: f.code, subject: f.subject, message: `Still open since ${open.since}: ${f.message}` });
      }
    }
  }
  for (const [k, open] of Object.entries(state.open)) {
    if (seen.has(k) || k === 'MONITOR_READ_FAILING|monitor') continue;
    delete state.open[k];
    const [code = k, subject = ''] = k.split('|');
    notify({ kind: 'resolved', severity: 'info', code, subject, message: `Cleared (open since ${open.since}).` });
  }

  // --- Parameter changes and events ----------------------------------------------------
  const watched = watchedValues(input.snapshot);
  if (state.watched) {
    for (const c of diffWatched(state.watched, watched)) notify({ kind: 'change', severity: 'warning', code: c.code, subject: c.subject, message: c.message });
  }
  state.watched = watched;
  // D14 / D15: the adapter emits price_below_band (drop passed through) or price_above_band
  // (pump answered with the last good price or the cap) each time Blend prices the asset.
  // One notification per asset and direction per hour, with the count and the extreme price.
  const bandEvents = (name: string, lower: boolean) => {
    const m = new Map<string, { count: number; ext: AdapterEvent }>();
    for (const e of input.events.filter((x) => x.name === name)) {
      const cur = m.get(e.subject);
      const price = BigInt(String(e.data['price'] ?? '0'));
      if (!cur) m.set(e.subject, { count: 1, ext: e });
      else {
        cur.count++;
        const best = BigInt(String(cur.ext.data['price'] ?? '0'));
        if (lower ? price < best : price > best) cur.ext = e;
      }
    }
    return m;
  };
  state.belowBandNotified ??= {};
  for (const [subject, { count, ext: low }] of bandEvents('price_below_band', true)) {
    const last = state.belowBandNotified[subject];
    if (last !== undefined && nowSecs - last < BELOW_BAND_NOTIFY_SECS) continue;
    state.belowBandNotified[subject] = nowSecs;
    notify({
      kind: 'event',
      severity: 'warning',
      code: 'PRICE_BELOW_BAND',
      subject,
      message: `The adapter passed a price below the lower band ${count} time(s) since the last poll: lowest ${String(low.data['price'])} against ref_price ${String(low.data['ref_price'])} (tx ${low.txHash}). A real drop, a push down or a stale ref_price: liquidations run at this price (D14). Check the source against NAV and lower ref_price if the drop is real.`,
      ledger: low.ledger,
    });
  }
  state.aboveBandNotified ??= {};
  for (const [subject, { count, ext: high }] of bandEvents('price_above_band', false)) {
    const last = state.aboveBandNotified[subject];
    if (last !== undefined && nowSecs - last < BELOW_BAND_NOTIFY_SECS) continue;
    state.aboveBandNotified[subject] = nowSecs;
    notify({
      kind: 'event',
      severity: 'alert',
      code: 'PRICE_ABOVE_BAND',
      subject,
      message: `The source priced ${subject} above the hard band ${count} time(s) since the last poll: highest ${String(high.data['price'])} against ref_price ${String(high.data['ref_price'])}; the adapter answered ${String(high.data['returned'])} (last good price or cap, D15; tx ${high.txHash}). Likely a push up. Liquidations keep running; if it lasts, consider stopping new borrowing with the pool guard.`,
      ledger: high.ledger,
    });
  }
  // D17: a fall held at the NAV line. Every Blend call during the hold emits it: hourly.
  state.unconfirmedNotified ??= {};
  for (const [subject, { count, ext: low }] of bandEvents('price_unconfirmed', true)) {
    const last = state.unconfirmedNotified[subject];
    if (last !== undefined && nowSecs - last < BELOW_BAND_NOTIFY_SECS) continue;
    state.unconfirmedNotified[subject] = nowSecs;
    notify({
      kind: 'event',
      severity: 'alert',
      code: 'PRICE_UNCONFIRMED',
      subject,
      message: `The source fell below the NAV line and the recent records do not confirm it: ${count} read(s) since the last poll held at ${String(low.data['answered'])} instead of ${String(low.data['price'])} (NAV ${String(low.data['nav'])}, tx ${low.txHash}). A push down (D12), or a real fall the NAV has not caught up with: liquidations wait until two thirds of the last confirm_secs of records are below the line (D17). If the fall is real and the NAV lags, the guardian can switch the hold off (nav_off). See GOVERNANCE §3.9.`,
      ledger: low.ledger,
    });
  }
  // D19: answers from the standby while the source is out. Every Blend call emits it: hourly.
  state.standbyNotified ??= {};
  for (const [subject, { count, ext: last }] of bandEvents('price_standby', false)) {
    const prev = state.standbyNotified[subject];
    if (prev !== undefined && nowSecs - prev < BELOW_BAND_NOTIFY_SECS) continue;
    state.standbyNotified[subject] = nowSecs;
    notify({
      kind: 'event',
      severity: 'alert',
      code: 'PRICE_STANDBY',
      subject,
      message: `The source has no usable price for ${subject}: ${count} read(s) since the last poll were answered from the standby, ${String(last.data['answered'])} (stored ${String(last.data['last_good'])}, NAV ${String(last.data['nav'])}, tx ${last.txHash}; D19). It ends fallback_secs after the stored price. It cannot see a fall: stop new borrowing with the pool guard, then fix or replace the source (GOVERNANCE.md §3.6).`,
      ledger: last.ledger,
    });
  }
  for (const e of input.events) {
    if (e.name === 'price_below_band' || e.name === 'price_above_band' || e.name === 'price_unconfirmed' || e.name === 'price_standby') continue;
    if (e.name === 'ref_price_set' && e.contract !== 'pool-guard') {
      const asset = input.snapshot.adapter.assets.find((x) => x.label === e.subject || x.asset === e.subject);
      const oldRef = BigInt(String(e.data['old_ref_price'] ?? '0'));
      const newRef = BigInt(String(e.data['ref_price'] ?? '0'));
      if (asset?.config?.mode === 'Fixed') {
        notify({ kind: 'event', severity: 'alert', code: 'FIXED_REF_CHANGED', subject: e.subject, message: `The fixed price of ${e.subject} moved ${oldRef} → ${newRef} outside the queue (tx ${e.txHash}). Since D16 the adapter refuses this; an older wasm is running. Every debt valuation in the pool changed with it.`, ledger: e.ledger });
        continue;
      }
      if (asset?.config && newRef < oldRef && (oldRef - newRef) * 10_000n > oldRef * BigInt(asset.config.cap_bps)) {
        notify({ kind: 'event', severity: 'alert', code: 'LARGE_REF_DROP', subject: e.subject, message: `ref_price of ${e.subject} fell ${oldRef} → ${newRef}, more than the ${asset.config.cap_bps} bps cap in one step (tx ${e.txHash}). Right for a real NAV drop; otherwise revoke the ref updater (admin or guardian, revoke_ref_updater).`, ledger: e.ledger });
        continue;
      }
    }
    if (e.contract === 'pool-guard' && e.name === 'admin_call' && RESERVE_CALLS.has(String(e.data['fn_name'] ?? ''))) {
      const args = JSON.stringify(e.data['args'] ?? [], (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x));
      notify({ kind: 'event', severity: 'alert', code: 'POOL_RESERVE_CHANGE', subject: 'pool', message: `The pool admin called ${String(e.data['fn_name'])} through the guard: ${args.slice(0, 600)} (tx ${e.txHash}). A queued reserve change applies after Blend's 7-day lock and can raise c_factor or supply_cap, and with them B_max.`, ledger: e.ledger });
      continue;
    }
    const fields = Object.entries(e.data)
      .map(([k, v]) => `${k} ${typeof v === 'object' && v !== null ? JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x)) : String(v)}`)
      .join(', ');
    const who = e.contract === 'pool-guard' ? 'Pool guard' : 'Adapter';
    notify({ kind: 'event', severity: eventSeverity(e.name), code: e.name.toUpperCase(), subject: e.subject, message: `${who} event ${e.name}${fields ? `: ${fields}` : ''} (tx ${e.txHash}).`, ledger: e.ledger });
  }
  if (input.eventLedger !== null) state.eventLedger = input.eventLedger;
  return { state, notifications: out };
}

/** Worst severity among the open findings. */
export function openVerdict(s: MonitorState): 'ok' | 'warning' | 'alert' {
  const sev = Object.values(s.open).map((o) => o.severity);
  return sev.includes('alert') ? 'alert' : sev.includes('warning') ? 'warning' : 'ok';
}

export function formatNotification(n: Notification): string {
  const tag = n.kind === 'resolved' ? 'RESOLVED' : n.kind === 'reminder' ? 'STILL OPEN' : n.severity.toUpperCase();
  return `${n.at} [${tag}] ${n.code} (${n.subject})${n.ledger !== null ? ` @${n.ledger}` : ''}: ${n.message}`;
}
