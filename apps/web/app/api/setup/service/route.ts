import { BadRequest } from '../../../../lib/server/analysis.ts';
import { isLocalRequest } from '../../../../lib/server/env.ts';
import { body, handle } from '../../../../lib/server/http.ts';
import { serviceAuthorize, serviceFundLp } from '../../../../lib/server/setup.ts';

export const runtime = 'nodejs';
export const maxDuration = 120;

/** Testnet helper services that sign with the project's own keys: local requests only. */
export async function POST(req: Request) {
  return handle(req, async () => {
    if (!isLocalRequest(req)) throw new BadRequest('testnet services answer local requests only');
    const b = (await body(req)) as Record<string, unknown>;
    if (b['action'] === 'fund-lp') return serviceFundLp(b);
    if (b['action'] === 'authorize') return serviceAuthorize(b);
    throw new BadRequest('unknown action');
  }, { timeoutMs: 115_000 });
}
