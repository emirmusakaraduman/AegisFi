/**
 * "Feed on need": the testnet mock oracles have no real feed, and GitHub's schedule may not run, so the
 * site keeps the price fresh itself. When the adapter status is read and the mock price is older than half
 * its max age, the server writes a fresh one and pokes the adapter, with the SAME code as the feeder
 * (scripts/testnet/src/feed.ts).
 *
 * - The price is the adapter's own `ref_price` (or the last record while it is near it). Nothing from a
 *   request reaches this module: `maybeFeed()` takes no request data.
 * - At most one attempt per FEED_MIN_INTERVAL_SECS in this process, concurrent callers share one attempt, and
 *   the planner itself skips a record under half its max age, so the chain bounds the writes across instances.
 * - FEEDER_SECRET is the only key used (the mock oracles' admin, nothing else). It is checked against the
 *   chain; if it holds another role or is not the mocks' admin, feeding is off and says why in the log.
 *   ADMIN_SECRET, WHALE_SECRET and RWA_ISSUER_SECRET are never used here.
 * - A failure is logged and never thrown: the status then reads the old price ("Testnet mock feed paused").
 */
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { checkFeederSetup, deploymentIds, runFeed, type FeedIds, type Soroban } from '@aegisfi/testnet-scripts';
import { env, repoRoot } from './env.ts';
import { chain } from './setup-common.ts';

export const FEED_MIN_INTERVAL_SECS = 120;
/** How long a key check (admin of the mocks) is trusted before it is read again. */
export const SETUP_RECHECK_SECS = 600;
/** A status request waits at most this long for a feed; the feed then goes on in the background. */
export const FEED_WAIT_MS = 25_000;

export type FeedOutcome = 'off' | 'throttled' | 'disabled' | 'attempted' | 'failed';

export interface FeedDeps {
  nowMs: () => number;
  secret: () => string;
  soroban: () => Soroban;
  ids: () => FeedIds;
  log: (m: string) => void;
}

const realDeps: FeedDeps = {
  nowMs: () => Date.now(),
  secret: () => env()['FEEDER_SECRET'] ?? '',
  soroban: () => chain(),
  ids: () => deploymentIds(repoRoot()),
  log: (m: string) => console.error(`[feed] ${m}`),
};

let lastAttemptMs = 0;
let inflight: Promise<FeedOutcome> | null = null;
let setup: { at: number; problem: string | null } | null = null;

/** For tests. */
export function resetFeedState(): void {
  lastAttemptMs = 0;
  inflight = null;
  setup = null;
}

async function attempt(d: FeedDeps): Promise<FeedOutcome> {
  const secret = d.secret();
  if (!StrKey.isValidEd25519SecretSeed(secret)) return 'off';
  const key = Keypair.fromSecret(secret);
  const soroban = d.soroban();
  const ids = d.ids();
  if (!setup || d.nowMs() - setup.at > SETUP_RECHECK_SECS * 1000) {
    const problem = await checkFeederSetup(soroban, key, ids);
    if (problem && problem !== setup?.problem) d.log(`feeding is off: ${problem}`);
    setup = { at: d.nowMs(), problem };
  }
  if (setup.problem) return 'disabled';
  const lines: string[] = [];
  const { failed, writes } = await runFeed(soroban, key, ids, { log: (m) => lines.push(m), poke: 'after-write' });
  if (failed) d.log(`a write failed:\n${lines.join('\n')}`);
  else if (writes > 0) d.log(`fed: ${writes} price record(s) written`);
  return failed ? 'failed' : 'attempted';
}

/**
 * Feed if it is due. Safe to call on every status read: it returns at once when throttled or off,
 * shares one attempt between concurrent callers, and never throws.
 */
export function maybeFeed(deps: FeedDeps = realDeps): Promise<FeedOutcome> {
  if (inflight) return inflight;
  if (!StrKey.isValidEd25519SecretSeed(deps.secret())) return Promise.resolve('off');
  if (deps.nowMs() - lastAttemptMs < FEED_MIN_INTERVAL_SECS * 1000) return Promise.resolve('throttled');
  lastAttemptMs = deps.nowMs();
  const run = attempt(deps)
    .catch((e: unknown): FeedOutcome => {
      deps.log(`feeding failed: ${e instanceof Error ? e.message.split('\n')[0]!.slice(0, 200) : 'unknown error'}`);
      return 'failed';
    })
    .finally(() => {
      inflight = null;
    });
  inflight = run;
  return run;
}

/** `maybeFeed`, but a caller waits no longer than `FEED_WAIT_MS`. */
export async function feedBeforeRead(deps?: FeedDeps): Promise<FeedOutcome> {
  const timeout = new Promise<FeedOutcome>((resolve) => setTimeout(() => resolve('attempted'), FEED_WAIT_MS).unref?.());
  return Promise.race([maybeFeed(deps), timeout]);
}
