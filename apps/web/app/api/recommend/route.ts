import { recommendFor } from '../../../lib/server/analysis.ts';
import { body, handle } from '../../../lib/server/http.ts';

export const runtime = 'nodejs';

export async function POST(req: Request) {
  return handle(req, async () => recommendFor(await body(req)));
}
