/**
 * What the workbench status bar says about the live AegisFi adapter on testnet.
 *
 * Reads only (simulation): the adapter's answer to `lastprice` per guarded
 * asset, its config (mode, reference price, cap, max age). The one thing that
 * matters to a pool is whether Blend would get a fresh price: a price older than
 * 24 hours or missing makes Blend abort the transaction (`InvalidPrice` #1210).
 */
import { StrKey } from '@stellar/stellar-sdk';
import { sep40AssetScVal } from '@aegisfi/testnet-scripts';
import { guardAddresses } from './guard.ts';
import { EXPLORER, chain } from './setup.ts';
import { feedBeforeRead } from './feed-on-demand.ts';

export type PriceState = 'fixed' | 'fresh' | 'aging' | 'stale' | 'none';

export interface AdapterAssetStatus {
  label: string;
  mode: 'Fixed' | 'Guarded';
  /** What the adapter answers Blend, USD; null when it answers None. */
  priceUsd: number | null;
  /** Seconds since the answered price was written; null for Fixed or None. */
  ageSecs: number | null;
  /** The highest price the adapter will pass up: reference × (1 + cap). Null for Fixed. */
  ceilingUsd: number | null;
  state: PriceState;
  /** Unix time of the newest record in the adapter's source oracle (the mock feed on testnet); null when unreadable or none. */
  sourceWrittenAt: number | null;
}

export interface AdapterStatus {
  adapter: string;
  explorer: string;
  readAt: number;
  assets: AdapterAssetStatus[];
  /** The worst state across assets: the one the status bar shows. */
  worst: PriceState;
}

/** Blend refuses a price older than this (CLAUDE.md, D15). */
export const BLEND_MAX_PRICE_AGE_SECS = 86_400;

const ORDER: PriceState[] = ['fixed', 'fresh', 'aging', 'stale', 'none'];

/** Fresh below half the source's max age, aging up to it, stale past it (the adapter then answers None). */
export function classifyAge(ageSecs: number, maxAgeSecs: number): PriceState {
  const limit = Math.min(maxAgeSecs > 0 ? maxAgeSecs : BLEND_MAX_PRICE_AGE_SECS, BLEND_MAX_PRICE_AGE_SECS);
  if (ageSecs > limit) return 'stale';
  return ageSecs > limit / 2 ? 'aging' : 'fresh';
}

export function worstState(states: PriceState[]): PriceState {
  return states.reduce<PriceState>((w, s) => (ORDER.indexOf(s) > ORDER.indexOf(w) ? s : w), 'fixed');
}

type Raw = Record<string, unknown>;

/** Decode one asset's config and answer into the status line; pure, so it is tested without a network. */
export function assetStatus(label: string, config: unknown, answer: unknown, decimals: number, now: number, sourceAnswer: unknown = null): AdapterAssetStatus {
  const c = (config ?? {}) as Raw;
  const modeRaw = Array.isArray(c['mode']) ? String(c['mode'][0]) : String(c['mode']);
  const mode = modeRaw === 'Fixed' ? 'Fixed' : 'Guarded';
  const scale = 10 ** decimals;
  const src = sourceAnswer && typeof sourceAnswer === 'object' ? Number((sourceAnswer as Raw)['timestamp']) : NaN;
  const sourceWrittenAt = Number.isFinite(src) && src > 0 ? src : null;
  const a = answer && typeof answer === 'object' ? (answer as Raw) : null;
  const priceUsd = a ? Number(a['price']) / scale : null;
  if (mode === 'Fixed') return { label, mode, priceUsd, ageSecs: null, ceilingUsd: null, state: priceUsd === null ? 'none' : 'fixed', sourceWrittenAt: null };
  const ref = Number(c['ref_price'] ?? 0) / scale;
  const capBps = Number(c['cap_bps'] ?? 0);
  const ceilingUsd = ref > 0 ? ref * (1 + capBps / 10_000) : null;
  if (!a || priceUsd === null || !(priceUsd > 0)) return { label, mode, priceUsd: null, ageSecs: null, ceilingUsd, state: 'none', sourceWrittenAt };
  const ageSecs = Math.max(0, now - Number(a['timestamp']));
  return { label, mode, priceUsd, ageSecs, ceilingUsd, state: classifyAge(ageSecs, Number(c['max_age_secs'] ?? 0)), sourceWrittenAt };
}

/** The adapter's `assets()` are SEP-40 `Asset` values: `['Stellar', C…]` or `['Other', symbol]`. Only the first kind is a token. */
export function stellarAssets(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list.map((x) => (Array.isArray(x) && x[0] === 'Stellar' ? String(x[1]) : null)).filter((x): x is string => x !== null && StrKey.isValidContract(x));
}

async function symbolOf(token: string): Promise<string> {
  try {
    const s = await chain().view(token, 'symbol');
    return typeof s === 'string' && s ? s : token.slice(0, 6);
  } catch {
    return token.slice(0, 6);
  }
}

export async function adapterStatus(nowOverride?: number): Promise<AdapterStatus> {
  const { adapter } = guardAddresses();
  // The testnet mock feed has no keeper of its own: write a fresh price first when it is due (throttled, never throws).
  await feedBeforeRead();
  const now = nowOverride ?? Math.floor(Date.now() / 1000); // after the feed, which can take seconds
  const c = chain();
  const [decimals, list, sourceOracle] = await Promise.all([c.view(adapter, 'decimals'), c.view(adapter, 'assets'), c.view(adapter, 'source_oracle').catch(() => null)]);
  const tokens = stellarAssets(list);
  const assets = await Promise.all(
    tokens.map(async (token) => {
      const sep = sep40AssetScVal({ kind: 'stellar', address: token });
      const [config, answer, label] = await Promise.all([c.view(adapter, 'asset_config', sep), c.view(adapter, 'lastprice', sep).catch(() => null), symbolOf(token)]);
      const first = assetStatus(label, config, answer, Number(decimals), now);
      if (first.mode !== 'Guarded' || first.state === 'fresh' || typeof sourceOracle !== 'string') return first;
      // Why is the answer old or missing? Say when the source oracle last got a price.
      const source = await c.view(sourceOracle, 'lastprice', sep).catch(() => null);
      return assetStatus(label, config, answer, Number(decimals), now, source);
    }),
  );
  return { adapter, explorer: EXPLORER, readAt: now, assets, worst: worstState(assets.map((a) => a.state)) };
}
