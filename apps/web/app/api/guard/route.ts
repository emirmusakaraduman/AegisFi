import { handle } from '../../../lib/server/http.ts';
import { guardView } from '../../../lib/server/guard.ts';

export const runtime = 'nodejs';

export async function GET(req: Request) {
  return handle(req, () => guardView());
}
