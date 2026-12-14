import { adapterStatus } from '../../../lib/server/adapter-status.ts';
import { handle } from '../../../lib/server/http.ts';

export const runtime = 'nodejs';

/** The live adapter's price freshness per guarded asset, for the workbench status bar (read only). */
export async function GET(req: Request) {
  return handle(req, () => adapterStatus());
}
