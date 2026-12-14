/**
 * An independent NAV for the Parameters step's "Issuer NAV" field.
 *
 * Reads RedStone's SEP-40 feed on MAINNET (simulation only, nothing is signed;
 * docs/INTERFACES.md §27) for the analysed token. The value is only a
 * SUGGESTION: the user sees its source and age and still presses Recompute,
 * because the NAV becomes the adapter's ref_price and must never be taken
 * silently from a feed. A token the feed does not carry gets `null`.
 */
import { Account, Contract, Keypair, Networks, StrKey, TransactionBuilder, rpc, scValToNative } from '@stellar/stellar-sdk';
import { sep40AssetScVal } from '@aegisfi/testnet-scripts';
import { BadRequest } from './analysis.ts';
import { env } from './env.ts';

/** RedStone SEP-40 feed, base USD (read 2026-12-07, docs/INTERFACES.md §27; same address as scripts/testnet nav-watch). */
export const NAV_FEED = 'CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF';
export const NAV_SOURCE = 'RedStone';
/** Older than this the suggestion is flagged: the feed's heartbeat is 12 h for USTRY. */
export const NAV_OLD_AFTER_SECS = 24 * 3600;
const DEFAULT_RPC = 'https://mainnet.sorobanrpc.com';

export interface NavSuggestion {
  source: string;
  feed: string;
  valueUsd: number;
  /** Unix seconds of the feed's record. */
  timestamp: number;
  ageSecs: number;
  old: boolean;
}

export function parseNavRequest(raw: unknown): string {
  const id = typeof (raw as Record<string, unknown> | null)?.['contractId'] === 'string' ? ((raw as Record<string, string>)['contractId'] ?? '').trim() : '';
  if (!StrKey.isValidContract(id)) throw new BadRequest('contractId must be a contract address (C…)');
  return id;
}

/** Turn a SEP-40 `lastprice` answer into a suggestion; pure, so it is tested without a network. */
export function toSuggestion(answer: unknown, decimals: number, now: number): NavSuggestion | null {
  const a = answer && typeof answer === 'object' ? (answer as { price?: unknown; timestamp?: unknown }) : null;
  if (!a || a.price === undefined || a.timestamp === undefined) return null;
  const valueUsd = Number(a.price) / 10 ** decimals;
  const timestamp = Number(a.timestamp);
  if (!(valueUsd > 0) || !Number.isFinite(valueUsd) || !Number.isFinite(timestamp)) return null;
  const ageSecs = Math.max(0, now - timestamp);
  return { source: NAV_SOURCE, feed: NAV_FEED, valueUsd, timestamp, ageSecs, old: ageSecs > NAV_OLD_AFTER_SECS };
}

async function view(server: rpc.Server, fn: string, ...args: Parameters<Contract['call']> extends [string, ...infer A] ? A : never): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), '0'), { fee: '100', networkPassphrase: Networks.PUBLIC })
    .addOperation(new Contract(NAV_FEED).call(fn, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) return null;
  return sim.result ? scValToNative(sim.result.retval) : null;
}

export async function suggestNav(contractId: string, now = Math.floor(Date.now() / 1000)): Promise<NavSuggestion | null> {
  const server = new rpc.Server(env()['RPC_URL_MAINNET'] ?? DEFAULT_RPC);
  try {
    const decimals = Number(await view(server, 'decimals'));
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) return null;
    const answer = await view(server, 'lastprice', sep40AssetScVal({ kind: 'stellar', address: contractId }));
    return toSuggestion(answer, decimals, now);
  } catch {
    // A feed that cannot be read is no reason to block the step: the field just stays manual.
    return null;
  }
}
