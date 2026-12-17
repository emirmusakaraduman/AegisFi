import { deploymentView } from '../../../lib/server/deployment.ts';
import { handle } from '../../../lib/server/http.ts';

export const runtime = 'nodejs';

/** The last testnet deployment (addresses from artifacts/deployment.json) plus the adapter's live answer. Read only. */
export async function GET(req: Request) {
  // ?live=0: addresses only, no RPC read of the adapter (the step 4 table needs just the adapter address).
  const live = new URL(req.url).searchParams.get('live') !== '0';
  return handle(req, () => deploymentView({ live }));
}
