import { checkHealth } from '../../../lib/server/health.ts';
import { handle } from '../../../lib/server/http.ts';

export const runtime = 'nodejs';

/** Reachability of Horizon and Soroban RPC, for the workbench status bar. */
export async function GET(req: Request) {
  return handle(req, () => checkHealth());
}
