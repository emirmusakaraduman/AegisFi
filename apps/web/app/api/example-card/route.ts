import { exampleCard } from '../../../lib/server/analysis.ts';
import { handle } from '../../../lib/server/http.ts';

export const runtime = 'nodejs';

export async function GET(req: Request) {
  return handle(req, () => exampleCard());
}
