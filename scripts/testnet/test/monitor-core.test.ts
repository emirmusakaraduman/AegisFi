import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MONITOR_THRESHOLDS,
  diffWatched,
  eventSeverity,
  formatNotification,
  initialState,
  monitorStep,
  openVerdict,
  watchedValues,
  type AdapterEvent,
  type MonitorState,
} from '../src/monitor-core.ts';
import { evaluateStatus, type StatusSnapshot } from '../src/status-checks.ts';
import { ADAPTER, GUARDED, NOW, RWA, SEQ, p, snapshot } from './status-fixtures.ts';

const T0 = new Date(NOW * 1000);
const at = (secs: number) => new Date((NOW + secs) * 1000);

/** One poll of `s` at `now`, with optional events. */
function step(state: MonitorState, s: StatusSnapshot | null, now: Date, events: AdapterEvent[] = []) {
  return monitorStep(state, { report: s ? evaluateStatus(s, undefined, now) : null, snapshot: s, events, eventLedger: s ? s.ledger.sequence : null, readError: s ? null : 'rpc down', now });
}
const kinds = (r: ReturnType<typeof step>) => r.notifications.map((n) => `${n.kind}:${n.code}`);

describe('monitorStep', () => {
  it('flags a cap held for 15 min, a stored price above the cap and a pinned dip (D15, D16)', () => {
    const capped = { sourcePrice: { price: p(1.2), timestamp: NOW - 60 }, adapterPrice: { price: p(1.1016), timestamp: NOW - 60 } };
    const a = step(initialState(ADAPTER, 'CPOOL'), snapshot(capped), T0);
    expect(kinds(a)).not.toContain('opened:CAPPED_STREAK');
    const b = step(a.state, snapshot(capped), at(15 * 60));
    expect(kinds(b)).toContain('opened:CAPPED_STREAK');
    expect(kinds(step(b.state, snapshot(), at(16 * 60)))).toContain('resolved:CAPPED_STREAK');
    // Stored above the cap: only an older wasm can do that.
    expect(kinds(step(initialState(ADAPTER, 'CPOOL'), snapshot({ lastGood: { price: p(1.2), timestamp: NOW - 60 } }), T0))).toContain('opened:STORED_ABOVE_CAP');
    // A dip stored, then the source pushed above the hard band.
    const pinned = snapshot({ lastGood: { price: p(0.5), timestamp: NOW - 600 }, sourcePrice: { price: p(2.16), timestamp: NOW - 60 } });
    expect(kinds(step(initialState(ADAPTER, 'CPOOL'), pinned, T0))).toContain('opened:DIP_PINNED');
  });

  it('alerts on a fixed ref move, a large ref drop, a revoked ref updater and reserve calls through the guard', () => {
    const ev = (name: string, subject: string, data: Record<string, unknown>, contract?: 'adapter' | 'pool-guard'): AdapterEvent => ({ ledger: 1, txHash: 'tx', name, subject, data, ...(contract ? { contract } : {}) });
    const r = step(initialState(ADAPTER, 'CPOOL'), snapshot(), T0, [
      ev('ref_price_set', 'USDC', { old_ref_price: 10n ** 14n, ref_price: 1n }),
      ev('ref_price_set', 'AEGRWA', { old_ref_price: p(1.08), ref_price: p(0.5) }),
      ev('ref_price_set', 'AEGRWA', { old_ref_price: p(1.08), ref_price: p(1.075) }),
      ev('ref_updater_revoked', 'adapter', { ref_updater: 'GREF', by: 'GGUARD' }),
      ev('admin_call', 'pool-guard', { fn_name: 'queue_set_reserve', args: [RWA, { c_factor: 9_500_000 }] }, 'pool-guard'),
      ev('borrowing_paused', 'pool-guard', { pool: 'CPOOL' }, 'pool-guard'),
    ]);
    const by = (code: string) => r.notifications.filter((n) => n.code === code);
    expect(by('FIXED_REF_CHANGED')[0]).toMatchObject({ severity: 'alert', subject: 'USDC' });
    expect(by('LARGE_REF_DROP')).toHaveLength(1);
    expect(by('REF_PRICE_SET')[0]).toMatchObject({ severity: 'warning' });
    expect(by('REF_UPDATER_REVOKED')[0]).toMatchObject({ severity: 'alert' });
    expect(by('POOL_RESERVE_CHANGE')[0]!.message).toContain('9500000');
    expect(by('BORROWING_PAUSED')[0]!.message).toMatch(/^Pool guard event/);
  });

  it('watches the ref updater and its queued replacement', () => {
    const a = watchedValues(snapshot({}, { refUpdater: 'GREF', queuedRefUpdater: null }));
    const b = watchedValues(snapshot({}, { refUpdater: 'GREF', queuedRefUpdater: { address: 'GNEW', eta: NOW + 7 * 86_400 } }));
    expect(diffWatched(a, b).map((c) => c.code)).toEqual(['QUEUED_REF_UPDATER_CHANGED']);
    // Older states without the field stay quiet.
    expect(diffWatched(watchedValues(snapshot()), b)).toEqual([]);
  });

  it('sends price_below_band as one warning per asset per hour, with the lowest price (D14)', () => {
    const ev = (price: bigint, ledger: number): AdapterEvent => ({ ledger, txHash: `tx${ledger}`, name: 'price_below_band', subject: 'AEGRWA', data: { price, ref_price: 108n, timestamp: 1n } });
    const a = step(initialState(ADAPTER, 'CPOOL'), snapshot(), T0, [ev(80n, 1), ev(75n, 2), ev(79n, 3)]);
    const n = a.notifications.filter((x) => x.code === 'PRICE_BELOW_BAND');
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ severity: 'warning', subject: 'AEGRWA' });
    expect(n[0]!.message).toContain('3 time(s)');
    expect(n[0]!.message).toContain('lowest 75');
    // Within the hour: quiet. After it: again.
    expect(kinds(step(a.state, snapshot(), at(1_800), [ev(70n, 4)]))).not.toContain('event:PRICE_BELOW_BAND');
    expect(kinds(step(a.state, snapshot(), at(3_600), [ev(70n, 5)]))).toContain('event:PRICE_BELOW_BAND');
    expect(eventSeverity('price_below_band')).toBe('warning');
  });

  it('sends price_above_band as one alert per asset per hour, with the highest price and what was returned (D15)', () => {
    const ev = (price: bigint, ledger: number): AdapterEvent => ({ ledger, txHash: `tx${ledger}`, name: 'price_above_band', subject: 'AEGRWA', data: { price, returned: 110n, ref_price: 108n, timestamp: 1n } });
    const a = step(initialState(ADAPTER, 'CPOOL'), snapshot(), T0, [ev(300n, 1), ev(10_800n, 2), ev(250n, 3)]);
    const n = a.notifications.filter((x) => x.code === 'PRICE_ABOVE_BAND');
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ severity: 'alert', ledger: 2 });
    expect(n[0]!.message).toMatch(/3 time\(s\).*highest 10800.*answered 110/);
    expect(step(a.state, snapshot(), at(600), [ev(300n, 4)]).notifications.filter((x) => x.code === 'PRICE_ABOVE_BAND')).toEqual([]);
    expect(step(a.state, snapshot(), at(3_601), [ev(300n, 5)]).notifications.filter((x) => x.code === 'PRICE_ABOVE_BAND')).toHaveLength(1);
  });

  it('sends price_standby as one alert per asset per hour (D19)', () => {
    const ev = (ledger: number): AdapterEvent => ({ ledger, txHash: `tx${ledger}`, name: 'price_standby', subject: 'AEGRWA', data: { answered: 108n, last_good: 108n, nav: 108n, timestamp: 1n } });
    const a = step(initialState(ADAPTER, 'CPOOL'), snapshot(), T0, [ev(1), ev(2)]);
    const n = a.notifications.filter((x) => x.code === 'PRICE_STANDBY');
    expect(n).toHaveLength(1);
    expect(n[0]!.severity).toBe('alert');
    expect(n[0]!.message).toMatch(/2 read\(s\).*standby, 108.*stop new borrowing/);
    expect(step(a.state, snapshot(), at(600), [ev(3)]).notifications.filter((x) => x.code === 'PRICE_STANDBY')).toEqual([]);
    expect(step(a.state, snapshot(), at(3_601), [ev(4)]).notifications.filter((x) => x.code === 'PRICE_STANDBY')).toHaveLength(1);
  });

  it('sends price_unconfirmed as one alert per asset per hour (D17), and nav_switched_off as an alert', () => {
    const ev = (price: bigint, ledger: number): AdapterEvent => ({ ledger, txHash: `tx${ledger}`, name: 'price_unconfirmed', subject: 'AEGRWA', data: { price, nav: 108n, answered: 104n, timestamp: 1n } });
    const a = step(initialState(ADAPTER, 'CPOOL'), snapshot(), T0, [ev(80n, 1), ev(70n, 2)]);
    const n = a.notifications.filter((x) => x.code === 'PRICE_UNCONFIRMED');
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ severity: 'alert', ledger: 2 });
    expect(n[0]!.message).toMatch(/2 read\(s\).*held at 104 instead of 70/);
    expect(step(a.state, snapshot(), at(600), [ev(60n, 3)]).notifications.filter((x) => x.code === 'PRICE_UNCONFIRMED')).toEqual([]);
    expect(eventSeverity('nav_switched_off')).toBe('alert');
    expect(eventSeverity('nav_oracle_set')).toBe('alert');
    expect(eventSeverity('nav_oracle_queued')).toBe('warning');
  });

  it('stays quiet on a healthy adapter and records what it watches', () => {
    const r = step(initialState(ADAPTER, 'CPOOL'), snapshot(), T0);
    expect(r.notifications).toEqual([]);
    expect(r.state.watched?.assets[RWA]?.config?.ref_price).toBe(String(GUARDED.ref_price));
    expect(r.state.eventLedger).toBe(SEQ);
    expect(openVerdict(r.state)).toBe('ok');
  });

  it('notifies a new alert once, reminds after remindSecs, and resolves it', () => {
    const paused = snapshot({ sourcePrice: { price: p(1.08), timestamp: NOW - 42_000 }, adapterPrice: null });
    const a = step(initialState(ADAPTER, 'CPOOL'), paused, T0);
    expect(kinds(a)).toContain('opened:SOURCE_STALE');
    expect(openVerdict(a.state)).toBe('alert');

    const b = step(a.state, paused, at(60));
    expect(kinds(b).filter((k) => k.startsWith('opened'))).toEqual([]);

    const c = step(b.state, paused, at(DEFAULT_MONITOR_THRESHOLDS.remindSecs + 1));
    expect(kinds(c)).toContain('reminder:SOURCE_STALE');

    const d = step(c.state, snapshot(), at(DEFAULT_MONITOR_THRESHOLDS.remindSecs + 61));
    expect(kinds(d)).toContain('resolved:SOURCE_STALE');
    expect(openVerdict(d.state)).toBe('ok');
  });

  it('escalates a warning that becomes an alert', () => {
    const first = step(initialState(ADAPTER, 'CPOOL'), snapshot({ sourcePrice: { price: p(1.08), timestamp: NOW - 600 } }), T0);
    expect(kinds(first)).toContain('opened:SOURCE_AGING');
    // The same code at a higher severity is announced again.
    const state = structuredClone(first.state);
    state.open['ABOVE_HARD_BAND|AEGRWA'] = { severity: 'warning', since: T0.toISOString(), lastNotified: T0.toISOString(), message: '' };
    const r = step(state, snapshot({ sourcePrice: { price: p(1.5), timestamp: NOW - 60 } }), at(60));
    expect(r.notifications.find((n) => n.code === 'ABOVE_HARD_BAND')?.message).toMatch(/^Escalated to alert/);
  });

  it('raises NONE_STREAK only after None has lasted noneStreakSecs', () => {
    const none = snapshot({ sourcePrice: { price: p(1.5), timestamp: NOW - 60 }, adapterPrice: null });
    const a = step(initialState(ADAPTER, 'CPOOL'), none, T0);
    expect(kinds(a)).not.toContain('opened:NONE_STREAK');
    expect(a.state.noneSince[RWA]).toBe(NOW);
    const b = step(a.state, none, at(DEFAULT_MONITOR_THRESHOLDS.noneStreakSecs));
    expect(kinds(b)).toContain('opened:NONE_STREAK');
    const c = step(b.state, snapshot(), at(DEFAULT_MONITOR_THRESHOLDS.noneStreakSecs + 60));
    expect(c.state.noneSince[RWA]).toBeUndefined();
    expect(kinds(c)).toContain('resolved:NONE_STREAK');
  });

  it('raises SUSTAINED_DEVIATION when the source stays beyond the cap from ref', () => {
    // −5%: inside the lower band (10%), beyond the 2% cap; no single-poll finding.
    const low = snapshot({ sourcePrice: { price: p(1.026), timestamp: NOW - 60 }, adapterPrice: { price: p(1.026), timestamp: NOW - 60 } });
    expect(evaluateStatus(low).findings.filter((f) => f.severity !== 'info')).toEqual([]);
    const a = step(initialState(ADAPTER, 'CPOOL'), low, T0);
    expect(kinds(a)).toEqual([]);
    const b = step(a.state, low, at(DEFAULT_MONITOR_THRESHOLDS.deviationSustainSecs));
    const n = b.notifications.find((x) => x.code === 'SUSTAINED_DEVIATION');
    expect(n?.severity).toBe('warning');
    expect(n?.message).toMatch(/-500 bps/);
    const c = step(b.state, snapshot(), at(DEFAULT_MONITOR_THRESHOLDS.deviationSustainSecs + 60));
    expect(c.state.deviationSince[RWA]).toBeUndefined();
  });

  it('reports parameter changes between polls', () => {
    const a = step(initialState(ADAPTER, 'CPOOL'), snapshot(), T0);
    const changed = snapshot({ config: { ...GUARDED, ref_price: p(1.09) } }, { guardian: 'GNEWGUARD' }, { status: 3 });
    changed.pool!.reserves[1] = { ...changed.pool!.reserves[1]!, cFactor: 9_000_000, supplyCap: 1n };
    const b = step(a.state, changed, at(60));
    const ch = b.notifications.filter((x) => x.kind === 'change');
    expect(ch.map((x) => x.code).sort()).toEqual(['GUARDIAN_CHANGED', 'POOL_STATUS_CHANGED', 'REF_PRICE_CHANGED', 'RESERVE_CHANGED']);
    expect(ch.find((x) => x.code === 'RESERVE_CHANGED')?.message).toMatch(/cFactor 8300000 → 9000000, supplyCap 680000000000 → 1/);
    expect(ch.every((x) => x.severity === 'warning')).toBe(true);
  });

  it('turns adapter events into notifications with their severity', () => {
    const events: AdapterEvent[] = [
      { ledger: SEQ - 3, txHash: 'aa', name: 'asset_config_queued', subject: 'AEGRWA', data: { eta: 1n, config: { cap_bps: 300 } } },
      { ledger: SEQ - 2, txHash: 'bb', name: 'asset_config_cancelled', subject: 'AEGRWA', data: { by: 'GGUARD' } },
      { ledger: SEQ - 1, txHash: 'cc', name: 'admin_proposed', subject: 'adapter', data: { admin: 'GA', pending_admin: 'GB' } },
    ];
    const r = step(initialState(ADAPTER, 'CPOOL'), snapshot(), T0, events);
    const ev = r.notifications.filter((x) => x.kind === 'event');
    expect(ev.map((x) => [x.code, x.severity, x.ledger])).toEqual([
      ['ASSET_CONFIG_QUEUED', 'warning', SEQ - 3],
      ['ASSET_CONFIG_CANCELLED', 'warning', SEQ - 2],
      ['ADMIN_PROPOSED', 'alert', SEQ - 1],
    ]);
    expect(ev[0]!.message).toMatch(/eta 1, config \{"cap_bps":300\}/);
  });

  it('alerts after repeated read failures and resolves when reads work again', () => {
    let s = initialState(ADAPTER, 'CPOOL');
    for (let i = 1; i < DEFAULT_MONITOR_THRESHOLDS.readFailuresAlert; i++) {
      const r = step(s, null, at(i * 60));
      expect(r.notifications).toEqual([]);
      s = r.state;
    }
    const fail = step(s, null, at(600));
    expect(kinds(fail)).toEqual(['monitor:MONITOR_READ_FAILING']);
    expect(openVerdict(fail.state)).toBe('alert');
    const again = step(fail.state, null, at(660));
    expect(again.notifications).toEqual([]);
    const ok = step(again.state, snapshot(), at(720));
    expect(kinds(ok)).toContain('resolved:MONITOR_READ_FAILING');
    expect(ok.state.readFailures).toBe(0);
  });
});

describe('helpers', () => {
  it('names changed fields and ignores unchanged ones', () => {
    const w = watchedValues(snapshot());
    expect(diffWatched(w, w)).toEqual([]);
    const w2 = watchedValues(snapshot({}, { pendingAdmin: 'GNEW' }, { status: 2 }));
    expect(diffWatched(w, w2).map((c) => c.code).sort()).toEqual(['PENDING_ADMIN_CHANGED', 'POOL_STATUS_CHANGED']);
  });

  it('ranks events by who must react', () => {
    expect(eventSeverity('borrowing_paused')).toBe('alert');
    expect(eventSeverity('price_above_band')).toBe('alert');
    expect(eventSeverity('admin_call')).toBe('warning');
    expect(eventSeverity('admin_set')).toBe('alert');
    expect(eventSeverity('ref_price_set')).toBe('warning');
    expect(eventSeverity('monitor_event_gap')).toBe('warning');
    expect(eventSeverity('something_else')).toBe('info');
  });

  it('formats one line per notification', () => {
    expect(formatNotification({ kind: 'resolved', severity: 'info', code: 'X', subject: 'pool', message: 'Cleared.', at: '2026-12-05T00:00:00.000Z', ledger: 5 })).toBe(
      '2026-12-05T00:00:00.000Z [RESOLVED] X (pool) @5: Cleared.',
    );
  });
});
