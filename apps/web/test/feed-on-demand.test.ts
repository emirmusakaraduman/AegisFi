import { Keypair, StrKey, scValToNative, type xdr } from '@stellar/stellar-sdk';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Soroban } from '@aegisfi/testnet-scripts';
import { FEED_MIN_INTERVAL_SECS, maybeFeed, resetFeedState, type FeedDeps } from '../lib/server/feed-on-demand.ts';
import { WEB_SECRETS, webOnly } from '../lib/server/env.ts';

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const ADAPTER = contract(1);
const SOURCE = contract(2);
const TOKEN = contract(3);
const feeder = Keypair.random();
const other = Keypair.random().publicKey();

const REF = 108n * 10n ** 12n; // 1.08 at 14 decimals
const NOW = 1_800_000_000;

interface World {
  sourceAdmin: string;
  adapterAdmin: string;
  last: { price: bigint; timestamp: number } | null;
  failInvoke: boolean;
}
const world = (): World => ({ sourceAdmin: feeder.publicKey(), adapterAdmin: other, last: { price: 5n * REF, timestamp: NOW - 5_000 }, failInvoke: false });

function fakeChain(w: World) {
  const invokes: { contract: string; fn: string; args: unknown[] }[] = [];
  let views = 0;
  const soroban = {
    server: {
      getLatestLedger: async () => ({ sequence: 1 }),
      getLedgers: async () => ({ ledgers: [{ ledgerCloseTime: String(NOW) }] }),
    },
    view: async (c: string, fn: string): Promise<unknown> => {
      views++;
      if (c === ADAPTER) {
        if (fn === 'decimals') return 14;
        if (fn === 'source_oracle') return SOURCE;
        if (fn === 'admin') return w.adapterAdmin;
        if (fn === 'guardian') return other;
        if (fn === 'assets') return [['Stellar', TOKEN]];
        if (fn === 'asset_config') return { mode: ['Guarded'], ref_price: REF, max_age_secs: 900 };
        if (fn === 'nav_oracle') return null;
      }
      if (c === SOURCE) {
        if (fn === 'decimals') return 14;
        if (fn === 'admin') return w.sourceAdmin;
        if (fn === 'lastprice') return w.last;
      }
      throw new Error(`unexpected view ${fn}`);
    },
    invoke: async (_key: unknown, c: string, fn: string, args: unknown[]) => {
      if (w.failInvoke) throw new Error('rpc down');
      invokes.push({ contract: c, fn, args });
      return { hash: 'h' };
    },
  };
  return { soroban: soroban as unknown as Soroban, invokes, views: () => views };
}

function deps(w: World, o: { secret?: string; clock?: { ms: number } } = {}) {
  const chain = fakeChain(w);
  const clock = o.clock ?? { ms: NOW * 1000 };
  const logs: string[] = [];
  const d: FeedDeps = {
    nowMs: () => clock.ms,
    secret: () => o.secret ?? feeder.secret(),
    soroban: () => chain.soroban,
    ids: () => ({ adapter: ADAPTER, source: SOURCE, nav: null }),
    log: (m) => logs.push(m),
  };
  return { d, chain, clock, logs };
}

const priceOf = (args: unknown[]): bigint => scValToNative(args[1] as xdr.ScVal) as bigint;

beforeEach(() => resetFeedState());

describe('feed on need', () => {
  it('writes the adapter reference price, never a price from anywhere else, and pokes', async () => {
    const w = world(); // the oracle holds 5 × ref, written 5000 s ago (stale)
    const { d, chain } = deps(w);
    expect(await maybeFeed(d)).toBe('attempted');
    const set = chain.invokes.find((i) => i.fn === 'set_price');
    expect(set?.contract).toBe(SOURCE);
    expect(priceOf(set!.args)).toBe(REF);
    expect(chain.invokes.map((i) => i.fn)).toEqual(['set_price', 'poke']);
  });

  it('leaves a record under half the max age alone (no write, no poke)', async () => {
    const w = world();
    w.last = { price: REF, timestamp: NOW - 100 };
    const { d, chain } = deps(w);
    await maybeFeed(d);
    expect(chain.invokes).toEqual([]);
  });

  it('feeds at most once per interval, and concurrent callers share one attempt', async () => {
    const w = world();
    const { d, chain, clock } = deps(w);
    const runs = await Promise.all([maybeFeed(d), maybeFeed(d), maybeFeed(d)]);
    expect(runs).toEqual(['attempted', 'attempted', 'attempted']);
    expect(chain.invokes.filter((i) => i.fn === 'set_price')).toHaveLength(1);

    const viewsAfterFirst = chain.views();
    clock.ms += (FEED_MIN_INTERVAL_SECS - 1) * 1000;
    expect(await maybeFeed(d)).toBe('throttled');
    expect(chain.views()).toBe(viewsAfterFirst); // no chain traffic at all while throttled
    clock.ms += 2000;
    expect(await maybeFeed(d)).toBe('attempted');
  });

  it('is off without a key, and closed if the key is not the mock oracle admin', async () => {
    expect(await maybeFeed(deps(world(), { secret: '' }).d)).toBe('off');

    resetFeedState();
    const w = world();
    w.sourceAdmin = other;
    const notAdmin = deps(w);
    expect(await maybeFeed(notAdmin.d)).toBe('disabled');
    expect(notAdmin.chain.invokes).toEqual([]);
    expect(notAdmin.logs.join()).toContain('feeding is off');
  });

  it('refuses a key that also holds the adapter admin role', async () => {
    const w = world();
    w.adapterAdmin = feeder.publicKey();
    const { d, chain, logs } = deps(w);
    expect(await maybeFeed(d)).toBe('disabled');
    expect(chain.invokes).toEqual([]);
    expect(logs.join()).toContain('no role but');
  });

  it('survives a failing write (the status then reads the old price)', async () => {
    const w = world();
    w.failInvoke = true;
    const { d, logs } = deps(w);
    await expect(maybeFeed(d)).resolves.toBe('failed');
    expect(logs.join()).toContain('write failed');
  });
});

describe('web secrets', () => {
  it('lets FEEDER_SECRET in and keeps every other key out', () => {
    expect(WEB_SECRETS).toContain('FEEDER_SECRET');
    const out = webOnly({ FEEDER_SECRET: 'S1', GUARDIAN_SECRET: 'S2', MULTISIG_SIGNER_SECRETS: 'S3', KEEPER_SECRET: 'S4', BORROWER_SECRET: 'S5', LIQUIDATOR_SECRET: 'S6', RPC_URL: 'u' });
    expect(Object.keys(out).sort()).toEqual(['FEEDER_SECRET', 'RPC_URL']);
  });
});
