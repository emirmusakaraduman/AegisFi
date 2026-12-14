import { body, handle } from '../../../../lib/server/http.ts';
import { submit } from '../../../../lib/server/setup.ts';

export const runtime = 'nodejs';
export const maxDuration = 90;

export async function POST(req: Request) {
  return handle(req, async () => submit(await body(req)), { timeoutMs: 85_000 });
}
