/**
 * Retry helpers for the testnet scripts. Only READS and friendbot calls are
 * retried: a transaction is never re-built here (Soroban.send resends the
 * same signed transaction itself), so a retry can never spend twice.
 */
import { setTimeout as sleep } from 'node:timers/promises';

export interface RetryOptions {
  /** Total tries including the first (default 4). */
  attempts?: number;
  /** Delay before the second try; doubles each time (default 500 ms). */
  baseMs?: number;
  /** Called before each wait, for a log line. */
  onRetry?: (error: unknown, attempt: number, waitMs: number) => void;
  /** Replaces the real sleep (tests). */
  sleepFn?: (ms: number) => Promise<unknown>;
}

const TRANSIENT_CODES = ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'];

/**
 * True for errors a second try can fix: network faults, timeouts, HTTP 408,
 * 429 and 5xx. A simulation error (the contract said no) or a 4xx is not.
 */
export function isTransient(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const e = error as { code?: unknown; status?: unknown; response?: { status?: unknown }; cause?: unknown; message?: unknown; name?: unknown };
  const status = Number(e.status ?? e.response?.status);
  if (Number.isFinite(status) && status > 0) return status === 408 || status === 429 || status >= 500;
  if (typeof e.code === 'string' && TRANSIENT_CODES.includes(e.code)) return true;
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return true;
  const msg = typeof e.message === 'string' ? e.message : '';
  if (/fetch failed|network|socket hang up|timed? ?out|Bad Gateway|Service Unavailable|Gateway Time-?out|rate.?limit|too many requests/i.test(msg)) return true;
  return e.cause !== undefined && e.cause !== error ? isTransient(e.cause) : false;
}

/** Run `fn`, retrying transient failures with exponential backoff; any other error is thrown at once. */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = Math.max(1, opts.attempts ?? 4);
  const wait = opts.sleepFn ?? sleep;
  let delay = opts.baseMs ?? 500;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= attempts || !isTransient(e)) throw e;
      opts.onRetry?.(e, attempt, delay);
      await wait(delay);
      delay *= 2;
    }
  }
}

/** Short, single-line text of an error for log output. */
export function errorText(e: unknown, max = 300): string {
  return (e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, max);
}

/**
 * Fund a testnet account with friendbot (retried on a busy or unreachable
 * friendbot). The error names the account and says what to do next.
 */
export async function fundWithFriendbot(url: string, account: string, opts: RetryOptions = {}): Promise<void> {
  await withRetry(async () => {
    const res = await fetch(`${url}?addr=${encodeURIComponent(account)}`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
      const err = new Error(`Friendbot failed for ${account}: HTTP ${res.status}. Testnet friendbot is sometimes down or rate-limited: wait a minute and run the script again (it resumes).`);
      (err as Error & { status?: number }).status = res.status;
      throw err;
    }
  }, opts);
}

/**
 * Watchdog: rejects after `ms` if `work` has not settled. The work itself is not
 * cancelled (JavaScript cannot), so a caller that sees this error must stop
 * rather than start overlapping work.
 */
export async function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`${what} did not finish within ${Math.round(ms / 1000)} s`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export class TimeoutError extends Error {
  override name = 'WatchdogTimeout';
}
