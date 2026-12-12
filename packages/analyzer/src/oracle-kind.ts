/**
 * Recognise what a pool's oracle is made from, read-only, so the pool scan does
 * not have to assume the worst case for oracles it can identify.
 *
 * Checked on Stellar mainnet 2026-12-12 (docs/INTERFACES.md §21.6):
 * - blend-capital `oracle-aggregator`: `oracles() -> Vec<{ address, decimals, index, resolution }>`;
 *   it forwards `lastprice` to those oracles.
 * - Reflector (SEP-40 + `resolution()`): the Stellar DEX feed has a `Stellar(SAC)`
 *   base and `Stellar` assets; the CEX/FX feeds have an `Other(USD)` base and
 *   `Other(symbol)` assets, so no Stellar venue can move them.
 *
 * Only these two shapes are recognised. Anything else (an admin-fed oracle, a
 * mixed feed, a call that fails inside the contract) is `null`: the scan then
 * keeps its worst-case assumption. A transport error (rate limit, network) is
 * thrown, not turned into `null`, so a flaky RPC cannot pass for "unknown".
 */
import type { ContractViewer } from './blend.ts';
import { SimulationError } from './soroban.ts';
import type { OracleKind } from './risk-card.ts';

export interface DetectedOracle {
  kind: Extract<OracleKind, 'dex' | 'aggregated'>;
  /** Human-readable basis, for the scan log. */
  basis: string;
}

/** Aggregators inside aggregators are followed this deep, no further. */
const MAX_DEPTH = 2;

/** Tag of a SEP-40 `Asset` in its native form (`['Stellar', address]` / `['Other', symbol]`). */
function tag(asset: unknown): 'Stellar' | 'Other' | null {
  const t = Array.isArray(asset) ? asset[0] : null;
  return t === 'Stellar' || t === 'Other' ? t : null;
}

/** The call is absent or failed inside the contract: not this kind of oracle. Transport errors propagate. */
async function tryView(viewer: ContractViewer, id: string, fn: string): Promise<unknown | undefined> {
  try {
    return await viewer.view(id, fn);
  } catch (e) {
    if (e instanceof SimulationError) return undefined;
    throw e;
  }
}

async function classify(viewer: ContractViewer, id: string, depth: number): Promise<DetectedOracle | null> {
  const subs = await tryView(viewer, id, 'oracles');
  if (subs !== undefined) {
    if (depth >= MAX_DEPTH || !Array.isArray(subs) || subs.length === 0) return null;
    const addresses = subs.map((s) => (s as { address?: unknown } | null)?.address);
    if (addresses.some((a) => typeof a !== 'string')) return null;
    const found: DetectedOracle[] = [];
    for (const a of addresses as string[]) {
      const d = await classify(viewer, a, depth + 1);
      if (d === null) return null; // one unrecognised feed: the whole oracle is unknown
      found.push(d);
    }
    // Every feed must be of one kind: a DEX feed next to a CEX feed can still be pushed through the DEX one.
    const kinds = new Set(found.map((f) => f.kind));
    if (kinds.size !== 1) return null;
    return { kind: found[0]!.kind, basis: `oracle-aggregator over ${found.length} feed(s): ${found.map((f) => f.basis).join('; ')}` };
  }

  // A Reflector-shaped feed: SEP-40 with `resolution`.
  if ((await tryView(viewer, id, 'resolution')) === undefined) return null;
  const base = tag(await tryView(viewer, id, 'base'));
  const assets = await tryView(viewer, id, 'assets');
  if (base === null || !Array.isArray(assets) || assets.length === 0) return null;
  const tags = new Set(assets.map(tag));
  if (base === 'Stellar' && tags.size === 1 && tags.has('Stellar')) return { kind: 'dex', basis: `${id} (Stellar-asset base and assets)` };
  if (base === 'Other' && tags.size === 1 && tags.has('Other')) return { kind: 'aggregated', basis: `${id} (Other-symbol base and assets)` };
  return null;
}

/** What the oracle is made from, or null when it is not one of the recognised shapes. */
export async function detectOracleKind(viewer: ContractViewer, oracleId: string): Promise<DetectedOracle | null> {
  return classify(viewer, oracleId, 0);
}
