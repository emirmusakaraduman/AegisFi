import { parseRiskCard } from '@aegisfi/risk-engine';
import { body, handle } from '../../../lib/server/http.ts';
import { applyEdits, parseEdits } from '../../../lib/server/params.ts';
import { asRecord } from '../../../lib/server/schemas.ts';
import { BadRequest, recommendFor, simulateFor } from '../../../lib/server/analysis.ts';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function POST(req: Request) {
  return handle(req, async () => {
    const b = asRecord(await body(req));
    const applied = applyEdits(recommendFor(b), parseEdits(b['edits']));
    if (applied.errors.length > 0) throw new BadRequest(`fix the parameters first: ${applied.errors.join('; ')}`);
    return simulateFor(parseRiskCard(b['card']), applied.report);
  });
}
