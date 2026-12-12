import { describe, expect, it } from 'vitest';
import { mapLimit } from '../src/analyze.ts';
import { fetchWithRetry, parseRetryAfter, type FetchResponseLike } from '../src/horizon.ts';

const res = (status: number, retryAfter?: string): FetchResponseLike =>
  ({
    ok: status < 400,
    status,
    statusText: '',
    headers: { get: (n: string) => (n.toLowerCase() === 'retry-after' ? (retryAfter ?? null) : null) },
    json: async () => ({}),
    text: async () => '',
  }) as FetchResponseLike;

describe('parseRetryAfter', () => {
  it('reads seconds and HTTP dates, and nothing else', () => {
    expect(parseRetryAfter('7', 0)).toBe(7000);
    expect(parseRetryAfter('1.5', 0)).toBe(1500);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
    expect(parseRetryAfter(new Date(1_000).toUTCString(), 4_000)).toBe(0);
    for (const bad of [null, undefined, '', 'soon', '-3']) expect(parseRetryAfter(bad, 0)).toBeNull();
  });
});

describe('fetchWithRetry waits', () => {
  const run = async (first: FetchResponseLike) => {
    const waits: number[] = [];
    let n = 0;
    const out = await fetchWithRetry(async () => (n++ === 0 ? first : res(200)), 'https://h.example', {}, { sleep: async (ms) => void waits.push(ms), random: () => 0.5 });
    return { out, waits };
  };

  it('honours Retry-After beyond the old 5 s cap', async () => {
    const { out, waits } = await run(res(429, '20'));
    expect(out.status).toBe(200);
    expect(waits).toEqual([20_000]);
  });

  it('caps a huge Retry-After at 30 s', async () => {
    expect((await run(res(429, '600'))).waits).toEqual([30_000]);
  });

  it('jitters the backoff within [0.5, 1) of the base when there is no header', async () => {
    expect((await run(res(503))).waits).toEqual([375]); // 500 ms × (0.5 + 0.5 × 0.5)
  });
});

describe('mapLimit', () => {
  it('never runs more than the limit at once and keeps the order', async () => {
    let live = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5], 2, async (x) => {
      peak = Math.max(peak, ++live);
      await new Promise((r) => setTimeout(r, 5));
      live--;
      return x * 10;
    });
    expect(out).toEqual([10, 20, 30, 40, 50]);
    expect(peak).toBe(2);
  });

  it('handles an empty list', async () => {
    expect(await mapLimit([], 3, async (x: number) => x)).toEqual([]);
  });
});
