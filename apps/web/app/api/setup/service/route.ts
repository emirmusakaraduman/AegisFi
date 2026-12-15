import { BadRequest } from '../../../../lib/server/analysis.ts';
import { isLocalRequest } from '../../../../lib/server/env.ts';
import { body, handle } from '../../../../lib/server/http.ts';
import { parseWith, serviceBody } from '../../../../lib/server/schemas.ts';
import { serviceAuthorize, serviceFundLp } from '../../../../lib/server/setup.ts';

export const runtime = 'nodejs';
export const maxDuration = 120;

/** Testnet helper services that sign with the project's own keys: local requests only. */
export async function POST(req: Request) {
  return handle(req, async () => {
    if (!isLocalRequest(req)) throw new BadRequest('testnet services answer local requests only');
    const b = parseWith(serviceBody, await body(req));
    return b.action === 'fund-lp' ? serviceFundLp(b) : serviceAuthorize(b);
  }, { timeoutMs: 115_000 });
}
