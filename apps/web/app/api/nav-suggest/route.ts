import { body, handle } from '../../../lib/server/http.ts';
import { parseNavRequest, suggestNav } from '../../../lib/server/nav-suggest.ts';

export const runtime = 'nodejs';

/** An independent NAV (RedStone, mainnet, read only) to pre-fill the Parameters step; `null` when the feed has none. */
export async function POST(req: Request) {
  return handle(req, async () => ({ suggestion: await suggestNav(parseNavRequest(await body(req))) }));
}
