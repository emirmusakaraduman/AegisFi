import { deploymentView } from '../../../lib/server/deployment.ts';
import { handle } from '../../../lib/server/http.ts';

export const runtime = 'nodejs';

/** The last testnet deployment (addresses from artifacts/deployment.json) plus the adapter's live answer. Read only. */
export async function GET(req: Request) {
  return handle(req, () => deploymentView());
}
