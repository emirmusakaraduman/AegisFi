import { BadRequest } from '../../../lib/server/analysis.ts';
import { isLocalRequest } from '../../../lib/server/env.ts';
import { body, handle } from '../../../lib/server/http.ts';
import { devSign } from '../../../lib/server/setup.ts';

export const runtime = 'nodejs';

export async function POST(req: Request) {
  return handle(req, async () => {
    if (!isLocalRequest(req)) throw new BadRequest('the dev signer answers local requests only');
    return devSign(await body(req));
  });
}
