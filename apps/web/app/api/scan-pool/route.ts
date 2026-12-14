import { poolList } from '../../../lib/server/pool-list.ts';
import { exampleScans, knownPools, parseScanRequest, scanFor } from '../../../lib/server/scan.ts';
import { body, handle } from '../../../lib/server/http.ts';

export const runtime = 'nodejs';
// A scan analyzes every collateral market (Horizon + RPC) one at a time.
export const maxDuration = 300;

/** The named mainnet pools, and with `?example=1` the committed mainnet scan. */
export async function GET(req: Request) {
  return handle(req, () => {
    const q = new URL(req.url).searchParams;
    if (q.get('example') === '1') return { reports: exampleScans() };
    if (q.get('list') === '1') return poolList();
    return { pools: knownPools() };
  });
}

export async function POST(req: Request) {
  // Expensive (Horizon + RPC per market): a low per-caller limit, timeout just under maxDuration.
  return handle(req, async () => scanFor(parseScanRequest(await body(req))), { timeoutMs: 290_000, ratePerMinute: 6 });
}
