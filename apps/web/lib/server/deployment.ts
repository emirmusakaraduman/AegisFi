/**
 * The last testnet deployment, for people without a wallet ("Inspect the last
 * testnet deployment" in workbench step 4): the public identifiers from
 * `artifacts/deployment.json` with explorer links, and the adapter's live
 * answer (read only, simulation). Nothing here signs or spends.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { StrKey } from '@stellar/stellar-sdk';
import { BadRequest } from './errors.ts';
import { repoRoot } from './env.ts';
import { adapterStatus, type AdapterStatus } from './adapter-status.ts';
import { EXPLORER } from './setup-common.ts';

export interface DeploymentItem {
  key: string;
  kind: 'contract' | 'account';
  id: string;
  /** What it is, from the deployment file. */
  role: string;
  url: string;
}

export interface DeploymentView {
  network: 'testnet';
  explorer: string;
  design: string | null;
  items: DeploymentItem[];
  /** The adapter's live state; null when the RPC could not be read (the addresses are still shown). */
  adapter: AdapterStatus | null;
  readAt: number;
}

type Raw = { design?: string; contracts?: Record<string, { id?: string; source?: string }>; accounts?: Record<string, { id?: string; role?: string }> };

const ORDER = ['guardedPool', 'aegisAdapter', 'poolGuard', 'mockSourceOracle', 'mockNavOracle'];

/** First clause of a long source note, so the page does not print a paragraph per contract. */
function brief(s: string | undefined): string {
  if (!s) return '';
  const cut = s.search(/[;(]/);
  return (cut > 0 ? s.slice(0, cut) : s).trim().slice(0, 140);
}

export function deploymentItems(raw: Raw): DeploymentItem[] {
  const items: DeploymentItem[] = [];
  const contracts = raw.contracts ?? {};
  for (const key of [...ORDER.filter((k) => k in contracts), ...Object.keys(contracts).filter((k) => !ORDER.includes(k))]) {
    const id = contracts[key]?.id;
    if (typeof id === 'string' && StrKey.isValidContract(id)) items.push({ key, kind: 'contract', id, role: brief(contracts[key]?.source), url: `${EXPLORER}/contract/${id}` });
  }
  for (const [key, a] of Object.entries(raw.accounts ?? {})) {
    if (typeof a?.id === 'string' && StrKey.isValidEd25519PublicKey(a.id)) items.push({ key, kind: 'account', id: a.id, role: a.role ?? '', url: `${EXPLORER}/account/${a.id}` });
  }
  return items;
}

export async function deploymentView(): Promise<DeploymentView> {
  let raw: Raw;
  try {
    raw = JSON.parse(readFileSync(join(repoRoot(), 'artifacts', 'deployment.json'), 'utf8')) as Raw;
  } catch (e) {
    throw new BadRequest(`artifacts/deployment.json cannot be read (${e instanceof Error ? e.message : String(e)})`);
  }
  const adapter = await adapterStatus().catch(() => null);
  return { network: 'testnet', explorer: EXPLORER, design: raw.design ?? null, items: deploymentItems(raw), adapter, readAt: Math.floor(Date.now() / 1000) };
}
