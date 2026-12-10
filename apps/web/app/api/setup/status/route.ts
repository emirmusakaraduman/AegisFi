import { body, handle } from '../../../../lib/server/http.ts';
import { status } from '../../../../lib/server/setup.ts';

export const runtime = 'nodejs';

export async function POST(req: Request) {
  return handle(req, async () => status(await body(req)));
}
