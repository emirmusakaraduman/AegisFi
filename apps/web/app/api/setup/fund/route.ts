import { body, handle } from '../../../../lib/server/http.ts';
import { fund } from '../../../../lib/server/setup.ts';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function POST(req: Request) {
  return handle(req, async () => fund(await body(req)));
}
