/**
 * The keeper's heartbeat.
 *
 * A keeper that has stopped is silent, and silence is not an event. Each round
 * the keeper writes a small file (and, if a URL is set, pings it: Healthchecks,
 * Uptime Kuma, Better Stack and similar "dead man's switch" services take a
 * plain GET, and `<url>/fail` for a failed run). The monitor reads the file and
 * raises KEEPER_SILENT when it is too old or the last round failed, so a dead
 * keeper is found before the stored price ages (D15, D16).
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { StatusFinding } from './status-checks.ts';

export interface Heartbeat {
  /** ISO time the round finished. */
  at: string;
  /** Rounds since the keeper started. */
  round: number;
  /** The round finished with nothing needing attention. */
  ok: boolean;
  pokes: number;
  error: string | null;
}

export function writeHeartbeat(file: string, hb: Heartbeat): void {
  mkdirSync(dirname(file), { recursive: true });
  // A unique temp name: two writers (a second keeper, a monitor test) never share one.
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(hb)}\n`);
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* nothing to clean */
    }
    throw e;
  }
}

/** null if the file is missing or not a heartbeat. */
export function readHeartbeat(file: string): Heartbeat | null {
  if (!existsSync(file)) return null;
  try {
    const o = JSON.parse(readFileSync(file, 'utf8')) as Partial<Heartbeat>;
    if (typeof o.at !== 'string' || !Number.isFinite(Date.parse(o.at)) || typeof o.ok !== 'boolean') return null;
    return { at: o.at, round: Number(o.round) || 0, ok: o.ok, pokes: Number(o.pokes) || 0, error: typeof o.error === 'string' ? o.error : null };
  } catch {
    return null;
  }
}

/**
 * The finding the monitor raises, or null when the keeper is alive and well.
 * A missing file is silence too: the monitor was told to watch a keeper.
 */
export function keeperFinding(beat: Heartbeat | null, now: Date, maxSilenceSecs: number): StatusFinding | null {
  if (beat === null) {
    return { code: 'KEEPER_SILENT', severity: 'alert', subject: 'keeper', message: 'There is no keeper heartbeat file (or it is unreadable): the keeper has never run here or its file was lost. The stored last good price is not being refreshed (D15).' };
  }
  const age = Math.floor((now.getTime() - Date.parse(beat.at)) / 1000);
  if (age > maxSilenceSecs) {
    return { code: 'KEEPER_SILENT', severity: 'alert', subject: 'keeper', message: `The keeper's last round finished ${Math.round(age / 60)} min ago (limit ${Math.round(maxSilenceSecs / 60)} min). It has stopped or cannot reach the network; the stored last good price is ageing (D15). Restart it (GOVERNANCE.md §3.11).` };
  }
  if (!beat.ok) {
    return { code: 'KEEPER_SILENT', severity: 'warning', subject: 'keeper', message: `The keeper's last round needed attention${beat.error ? ` (${beat.error})` : ''}: a poke failed or a stored price is missing or old. Read its log.` };
  }
  return null;
}

/** Ping a dead-man's-switch URL. Never throws: a down ping service must not stop the keeper. */
export async function pingHeartbeat(url: string, ok: boolean, fetchFn: typeof fetch = fetch): Promise<boolean> {
  const target = ok ? url : `${url.replace(/\/+$/, '')}/fail`;
  try {
    const r = await fetchFn(target, { method: 'GET', signal: AbortSignal.timeout(10_000) });
    return r.ok;
  } catch {
    return false;
  }
}
