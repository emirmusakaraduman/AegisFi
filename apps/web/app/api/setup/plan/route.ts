import { body, handle } from '../../../../lib/server/http.ts';
import { applyEdits, parseEdits } from '../../../../lib/server/params.ts';
import { BadRequest, recommendFor } from '../../../../lib/server/analysis.ts';
import { asRecord } from '../../../../lib/server/schemas.ts';
import { planHash, type Plan } from '../../../../lib/server/setup.ts';

export const runtime = 'nodejs';

/** The exact values step 4 puts on chain, from the card, assumptions and edits. */
export async function POST(req: Request) {
  return handle(req, async () => {
    const b = asRecord(await body(req));
    const applied = applyEdits(recommendFor(b), parseEdits(b['edits']));
    if (applied.errors.length > 0) throw new BadRequest(`fix the parameters first: ${applied.errors.join('; ')}`);
    const rec = applied.report.recommendations!;
    const plan: Plan = {
      minCollateral: String(rec.pool.min_collateral.onChain),
      rwaReserve: rec.rwaReserve.config,
      usdcReserve: applied.usdcReserve,
      adapter: rec.adapter.rwa.config,
    };
    return { plan, planHash: planHash(plan), derived: applied.derived, warnings: applied.warnings };
  });
}
