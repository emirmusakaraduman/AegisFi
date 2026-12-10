/** Are Horizon and Soroban RPC reachable? One cheap request each, cached for 30 s. */
import { env } from './env.ts';

export interface Endpoint {
  id: 'horizon-mainnet' | 'rpc-mainnet' | 'horizon-testnet' | 'rpc-testnet';
  label: string;
  ok: boolean;
}
export interface Health {
  checkedAt: string;
  endpoints: Endpoint[];
}

const TTL_MS = 30_000;
const TIMEOUT_MS = 4_000;
let cache: { at: number; value: Health } | null = null;

async function ping(url: string, rpc: boolean): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: rpc ? 'POST' : 'GET',
      headers: rpc ? { 'Content-Type': 'application/json' } : {},
      body: rpc ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }) : null,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: 'no-store',
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function checkHealth(now: number = Date.now(), pinger: typeof ping = ping): Promise<Health> {
  if (cache && now - cache.at < TTL_MS) return cache.value;
  const e = env();
  const urls = {
    'horizon-mainnet': e['HORIZON_URL_MAINNET'] ?? 'https://horizon.stellar.org',
    'rpc-mainnet': e['RPC_URL_MAINNET'] ?? 'https://mainnet.sorobanrpc.com',
    'horizon-testnet': e['HORIZON_URL'] ?? 'https://horizon-testnet.stellar.org',
    'rpc-testnet': e['RPC_URL'] ?? 'https://soroban-testnet.stellar.org',
  } as const;
  const defs: Omit<Endpoint, 'ok'>[] = [
    { id: 'horizon-mainnet', label: 'Horizon (mainnet)' },
    { id: 'rpc-mainnet', label: 'Soroban RPC (mainnet)' },
    { id: 'horizon-testnet', label: 'Horizon (testnet)' },
    { id: 'rpc-testnet', label: 'Soroban RPC (testnet)' },
  ];
  const endpoints = await Promise.all(defs.map(async (d) => ({ ...d, ok: await pinger(urls[d.id], d.id.startsWith('rpc')) })));
  const value = { checkedAt: new Date(now).toISOString(), endpoints };
  cache = { at: now, value };
  return value;
}
