import { describe, expect, it } from 'vitest';
import { HorizonClient } from '../src/horizon.ts';

describe('Horizon link following', () => {
  it('refuses a host that only shares the base URL as a prefix', async () => {
    const seen: string[] = [];
    const fetchFn = async (url: string) => {
      seen.push(url);
      return new Response(JSON.stringify({ _embedded: { records: [{}] }, _links: { next: { href: 'https://horizon.stellar.org.attacker.example/x' } } }), { status: 200 });
    };
    const h = new HorizonClient('https://horizon.stellar.org', fetchFn as never);
    await expect((h as unknown as { collect: (p: string, q: object, n: number) => Promise<unknown> }).collect('/trades', { limit: '1' }, 3)).rejects.toThrow(/Refusing/);
    expect(seen).toEqual(['https://horizon.stellar.org/trades?limit=1']);
  });
});
