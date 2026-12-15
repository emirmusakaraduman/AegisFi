/** Friendbot: testnet XLM for a wallet that has no account yet. */
import { BadRequest } from './errors.ts';
import { env } from './env.ts';
import { addressBody, asRecord, parseWith } from './schemas.ts';
import { chain } from './setup-common.ts';

export async function fund(raw: unknown): Promise<{ funded: boolean }> {
  const address = parseWith(addressBody, asRecord(raw)).address;
  const c = chain();
  try {
    await c.server.getAccount(address);
    return { funded: false };
  } catch {
    // not on the network yet
  }
  const url = env()['FRIENDBOT_URL'];
  if (!url) throw new Error('FRIENDBOT_URL is not set');
  const res = await fetch(`${url}?addr=${encodeURIComponent(address)}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new BadRequest(`friendbot returned HTTP ${res.status}`);
  return { funded: true };
}
