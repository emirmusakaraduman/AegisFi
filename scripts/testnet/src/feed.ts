/**
 * The testnet mock feed, shared by the GitHub/CLI feeder (feeder.ts) and the web
 * server's on-demand feeding (apps/web/lib/server/feed-on-demand.ts): which
 * prices to write to the mock source and NAV oracles, and the poke. The price is
 * always planned from the adapter's own `ref_price` (feeder-core.ts); nothing a
 * caller passes in changes it.
 *
 * Library code: no process access, no env, no exit. Testnet mocks only.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Keypair } from '@stellar/stellar-sdk';
import { i128, u64 } from './blend.ts';
import { planFeed } from './feeder-core.ts';
import { Soroban, sep40AssetScVal } from './soroban.ts';

/** status.ts calls a Fixed asset's source quote stale after 1 h (FIXED_PEG_UNMONITORED). */
export const PEG_QUOTE_MAX_AGE_SECS = 3600;

export interface FeedIds {
  adapter: string;
  source: string;
  nav: string | null;
}

interface Deployment {
  contracts: Record<string, { id: string } | undefined>;
}

/** Contract ids from artifacts/deployment.json (public identifiers). */
export function deploymentIds(root: string): FeedIds {
  const d = JSON.parse(readFileSync(join(root, 'artifacts', 'deployment.json'), 'utf8')) as Deployment;
  const id = (k: string) => d.contracts[k]?.id ?? null;
  const [adapter, source] = [id('aegisAdapter'), id('mockSourceOracle')];
  if (!adapter || !source) throw new Error('artifacts/deployment.json has no aegisAdapter or mockSourceOracle');
  return { adapter, source, nav: id('mockNavOracle') };
}

export async function ledgerTime(soroban: Soroban): Promise<number> {
  const latest = await soroban.server.getLatestLedger();
  const page = await soroban.server.getLedgers({ startLedger: latest.sequence, pagination: { limit: 1 } });
  const t = Number(page.ledgers[0]?.ledgerCloseTime);
  if (!Number.isSafeInteger(t) || t <= 0) throw new Error(`RPC gave no close time for ledger ${latest.sequence}`);
  return t;
}

/**
 * Whether `key` may feed: the adapter must read the mock source of the deployment file, and `key`
 * must be the admin of the mocks (and, by being only that, hold no other role: that part is
 * about how the key was made, see transfer-mock-admin.ts). Returns the problem, or null when fine.
 */
export async function checkFeederSetup(soroban: Soroban, key: Keypair, ids: FeedIds): Promise<string | null> {
  const sourceOnChain = String(await soroban.view(ids.adapter, 'source_oracle'));
  if (sourceOnChain !== ids.source) return `the adapter reads ${sourceOnChain}, not the mock ${ids.source} of artifacts/deployment.json: nothing written`;
  // The key may be the mocks' admin and nothing else: not the adapter's admin or guardian.
  for (const role of ['admin', 'guardian']) {
    const holder = await soroban.view(ids.adapter, role).catch(() => null);
    if (holder !== null && String(holder) === key.publicKey()) return `the feeder key is the adapter's ${role}: it must hold no role but the mock oracles' admin`;
  }
  for (const [label, id] of [['source mock', ids.source], ['NAV mock', ids.nav]] as const) {
    if (!id) continue;
    const admin = String(await soroban.view(id, 'admin'));
    if (admin !== key.publicKey()) return `${label} ${id}: admin is ${admin}, not the feeder key ${key.publicKey()} (run transfer-mock-admin.ts)`;
  }
  return null;
}

type Raw = Record<string, unknown>;
interface AssetCfg {
  fixed: boolean;
  refPrice: bigint;
  maxAgeSecs: number;
  navMaxAgeSecs: number | null;
}

function decodeConfig(v: unknown): AssetCfg | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Raw;
  const mode = Array.isArray(o['mode']) ? String(o['mode'][0]) : String(o['mode']);
  const navOn = Array.isArray(o['nav_asset']) && o['nav_asset'][0] === 'Feed';
  return { fixed: mode === 'Fixed', refPrice: BigInt(o['ref_price'] as bigint), maxAgeSecs: Number(o['max_age_secs']), navMaxAgeSecs: navOn ? Number(o['nav_max_age_secs']) : null };
}

function decodePrice(v: unknown): { price: bigint; timestamp: number } | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Raw;
  return { price: BigInt(o['price'] as bigint), timestamp: Number(o['timestamp']) };
}

/** The newest record of the mock source for an asset (null if none or unreadable). */
export async function sourceRecord(soroban: Soroban, ids: FeedIds, token: string): Promise<{ price: bigint; timestamp: number } | null> {
  return decodePrice(await soroban.view(ids.source, 'lastprice', sep40AssetScVal({ kind: 'stellar', address: token })).catch(() => null));
}

export interface FeedResult {
  failed: boolean;
  /** Prices written (source and NAV records). */
  writes: number;
}

/**
 * Writes a price close to the adapter's reference to the mock oracles where the record is old, then
 * pokes the adapter (Guarded assets: always, or only after a write with `poke: 'after-write'`, which the web
 * server uses to keep its transaction count low). `dry` only logs. A failed write is logged and counted, never thrown.
 */
export async function runFeed(soroban: Soroban, key: Keypair, ids: FeedIds, opts: { dry?: boolean; log?: (m: string) => void; now?: number; poke?: 'always' | 'after-write' } = {}): Promise<FeedResult> {
  const log = opts.log ?? (() => undefined);
  const dry = opts.dry === true;
  const now = opts.now ?? (await ledgerTime(soroban));
  const adapterDecimals = Number(await soroban.view(ids.adapter, 'decimals'));
  const sourceDecimals = Number(await soroban.view(ids.source, 'decimals'));
  const navDecimals = ids.nav ? Number(await soroban.view(ids.nav, 'decimals')) : 0;
  const navOracle = ids.nav ? await soroban.view(ids.adapter, 'nav_oracle').catch(() => null) : null;
  const tokens = ((await soroban.view(ids.adapter, 'assets')) as unknown[]).map((x) => (Array.isArray(x) && x[0] === 'Stellar' ? String(x[1]) : null)).filter((x): x is string => x !== null);

  let failed = false;
  let writes = 0;
  for (const token of tokens) {
    const asset = sep40AssetScVal({ kind: 'stellar', address: token });
    const cfg = decodeConfig(await soroban.view(ids.adapter, 'asset_config', asset));
    if (!cfg) continue;
    // A Fixed asset (USDC) never reads the source for its answer; the source quote only lets the monitor watch the peg.
    const fixed = cfg.fixed;
    const targets: { label: string; oracle: string; decimals: number; maxAge: number }[] = [
      { label: fixed ? 'source (peg quote)' : 'source', oracle: ids.source, decimals: sourceDecimals, maxAge: fixed ? Math.min(cfg.maxAgeSecs, PEG_QUOTE_MAX_AGE_SECS) : cfg.maxAgeSecs },
    ];
    if (!fixed && ids.nav && cfg.navMaxAgeSecs !== null && navOracle === ids.nav) targets.push({ label: 'NAV', oracle: ids.nav, decimals: navDecimals, maxAge: cfg.navMaxAgeSecs });
    const before = writes;
    for (const t of targets) {
      const last = decodePrice(await soroban.view(t.oracle, 'lastprice', asset).catch(() => null));
      const d = planFeed(cfg.refPrice, last, 10n ** BigInt(adapterDecimals - t.decimals), t.maxAge, now);
      if (d.action === 'skip' || d.price === null) {
        log(`  ${t.label}: skip (${d.reason})`);
        continue;
      }
      if (dry) {
        log(`  ${t.label}: would write ${d.price} @ ${now} (${d.reason})`);
        continue;
      }
      try {
        const { hash } = await soroban.invoke(key, t.oracle, 'set_price', [asset, i128(d.price), u64(now)], `${t.label} set_price`);
        writes++;
        log(`  ${t.label}: wrote ${d.price} @ ${now} (${d.reason}; tx ${hash})`);
      } catch (e) {
        failed = true;
        log(`  ${t.label}: write failed: ${e instanceof Error ? e.message.slice(0, 300) : String(e).slice(0, 300)}`);
      }
    }
    if (dry || fixed || (opts.poke === 'after-write' && writes === before)) continue;
    try {
      const { hash } = await soroban.invoke(key, ids.adapter, 'poke', [asset], 'poke');
      log(`  poke: ok (tx ${hash})`);
    } catch (e) {
      failed = true;
      log(`  poke failed: ${e instanceof Error ? e.message.slice(0, 300) : String(e).slice(0, 300)}`);
    }
  }
  return { failed, writes };
}
