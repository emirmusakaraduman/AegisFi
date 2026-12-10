import { body, handle } from '../../../../lib/server/http.ts';
import { recover } from '../../../../lib/server/setup.ts';

export const runtime = 'nodejs';
export const maxDuration = 60;

/** Find the pool this wallet deployed for this plan (the browser lost the answer). */
export async function POST(req: Request) {
  return handle(req, async () => recover(await body(req)));
}
