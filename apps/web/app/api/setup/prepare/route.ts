import { body, handle } from '../../../../lib/server/http.ts';
import { prepare } from '../../../../lib/server/setup.ts';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function POST(req: Request) {
  return handle(req, async () => prepare(await body(req)));
}
