import { body, handle } from '../../../../lib/server/http.ts';
import { guardPrepare } from '../../../../lib/server/guard.ts';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function POST(req: Request) {
  return handle(req, async () => guardPrepare(await body(req)));
}
