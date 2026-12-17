#!/usr/bin/env node
/**
 * Records, for every contract in artifacts/deployment.json that has none yet, the
 * hash of the transaction that created it (`createTx`), so the workbench can link
 * each deployed contract to its creation on stellar.expert.
 *
 *   node scripts/testnet/src/record-create-txs.ts [--check]
 *
 * Run it after updating artifacts/deployment.json for a new deployment (CLAUDE.md,
 * "Değişen kontrat testnette yeni wasm ister"). Read-only against public indexers:
 * stellar.expert for the creation ledger time and creator, Horizon for the creator's
 * operations. It never signs. `--check` only reports what is missing (exit 1).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { REPO_ROOT } from './cli.ts';

const EXPERT = 'https://api.stellar.expert/explorer/testnet';
const HORIZON = 'https://horizon-testnet.stellar.org';

export interface HostOp {
  type: string;
  created_at: string;
  transaction_hash: string;
}

/** The creation transaction: the one invoke_host_function of the creator closed in the contract's creation second. Null if none or several. */
export function pickCreateTx(ops: HostOp[], createdSecs: number): string | null {
  const hit = ops.filter((o) => o.type === 'invoke_host_function' && Date.parse(o.created_at) / 1000 === createdSecs);
  return hit.length === 1 ? (hit[0]?.transaction_hash ?? null) : null;
}

async function json(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

async function creatorOps(creator: string): Promise<HostOp[]> {
  const ops: HostOp[] = [];
  let url: string | null = `${HORIZON}/accounts/${creator}/operations?order=desc&limit=200&include_failed=false`;
  for (let page = 0; page < 5 && url; page++) {
    const r = (await json(url)) as { _embedded: { records: HostOp[] }; _links: { next: { href: string } } };
    ops.push(...r._embedded.records);
    url = r._embedded.records.length > 0 ? r._links.next.href : null;
  }
  return ops;
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { check: { type: 'boolean' } } });
  const path = join(REPO_ROOT, 'artifacts', 'deployment.json');
  const raw = readFileSync(path, 'utf8');
  const d = JSON.parse(raw) as { contracts: Record<string, { id: string; createTx?: string }> };
  let missing = 0;
  for (const [key, c] of Object.entries(d.contracts)) {
    if (c.createTx) continue;
    missing++;
    if (values.check) {
      process.stdout.write(`${key}: no createTx\n`);
      continue;
    }
    const info = (await json(`${EXPERT}/contract/${c.id}`)) as { created?: number; creator?: string };
    const hash = info.created && info.creator ? pickCreateTx(await creatorOps(info.creator), info.created) : null;
    if (!hash) {
      process.stdout.write(`${key}: creation transaction not found (older than the indexer keeps, or ambiguous); left empty\n`);
      continue;
    }
    c.createTx = hash;
    missing--;
    process.stdout.write(`${key}: ${hash}\n`);
  }
  if (!values.check) writeFileSync(path, `${JSON.stringify(d, null, 2)}${raw.endsWith('\n') ? '\n' : ''}`);
  return missing > 0 && values.check ? 1 : 0;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replaceAll('\\', '/').split('/').pop() ?? '')) {
  main().then(
    (c) => process.exit(c),
    (e: unknown) => {
      process.stderr.write(`record-create-txs: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(2);
    },
  );
}
