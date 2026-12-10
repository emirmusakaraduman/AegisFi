import { handle } from '../../../../lib/server/http.ts';
import { info } from '../../../../lib/server/setup.ts';

export const runtime = 'nodejs';

export async function GET(req: Request) {
  return handle(req, () => info());
}
