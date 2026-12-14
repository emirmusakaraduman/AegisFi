/** Client-safe: where a queued pool admin move stands. (The server module reads files, so the page cannot import it at runtime.) */
export type GuardPhase = 'none' | 'waiting' | 'ready' | 'expired';

const GRACE_SECS = 7 * 86_400;

export function queuePhase(q: { eta: number } | null, nowSec: number, graceSecs: number = GRACE_SECS): GuardPhase {
  if (!q) return 'none';
  if (nowSec < q.eta) return 'waiting';
  return nowSec > q.eta + graceSecs ? 'expired' : 'ready';
}
