import { demoCard, exampleCard } from '../../../lib/server/analysis.ts';
import { handle } from '../../../lib/server/http.ts';

export const runtime = 'nodejs';

export async function GET(req: Request) {
  return handle(req, () => (new URL(req.url).searchParams.get('demo') === '1' ? demoCard() : exampleCard()));
}
