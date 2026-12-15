import { body, handle } from '../../../lib/server/http.ts';
import { applyEdits, parseEdits } from '../../../lib/server/params.ts';
import { asRecord } from '../../../lib/server/schemas.ts';
import { recommendFor } from '../../../lib/server/analysis.ts';

export const runtime = 'nodejs';

/** Recompute the recommendation from the card (never trust a report sent by the browser), then apply the edits. */
export async function POST(req: Request) {
  return handle(req, async () => {
    const b = asRecord(await body(req));
    return applyEdits(recommendFor(b), parseEdits(b['edits']));
  });
}
