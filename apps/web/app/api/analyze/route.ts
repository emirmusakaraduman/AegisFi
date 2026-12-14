import { analyze, parseAnalyzeRequest } from '../../../lib/server/analysis.ts';
import { body, handle } from '../../../lib/server/http.ts';

export const runtime = 'nodejs';
export const maxDuration = 120;

export async function POST(req: Request) {
  return handle(req, async () => analyze(parseAnalyzeRequest(await body(req))), { timeoutMs: 115_000 });
}
