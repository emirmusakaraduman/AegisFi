import { describe, expect, it, vi } from 'vitest';
import { errorText, fundWithFriendbot, isTransient, withRetry } from '../src/retry.ts';

const noSleep = async () => undefined;

describe('isTransient', () => {
  it('retries network faults, timeouts, 429 and 5xx', () => {
    expect(isTransient(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isTransient(new Error('fetch failed'))).toBe(true);
    expect(isTransient(Object.assign(new Error('x'), { response: { status: 503 } }))).toBe(true);
    expect(isTransient(Object.assign(new Error('x'), { status: 429 }))).toBe(true);
    expect(isTransient(Object.assign(new Error('outer'), { cause: Object.assign(new Error('x'), { code: 'ETIMEDOUT' }) }))).toBe(true);
  });
  it('does not retry a rejected call or a 4xx', () => {
    expect(isTransient(new Error('HostError: Error(Contract, #3)'))).toBe(false);
    expect(isTransient(Object.assign(new Error('x'), { status: 400 }))).toBe(false);
    expect(isTransient('plain string')).toBe(false);
  });
});

describe('withRetry', () => {
  it('retries a transient failure with doubling delays, then succeeds', async () => {
    const waits: number[] = [];
    let calls = 0;
    const out = await withRetry(
      async () => {
        if (++calls < 3) throw new Error('fetch failed');
        return 'ok';
      },
      { baseMs: 100, sleepFn: async (ms) => void waits.push(ms) },
    );
    expect(out).toBe('ok');
    expect(waits).toEqual([100, 200]);
  });
  it('gives up after `attempts` and throws the last error', async () => {
    const fn = vi.fn(async () => {
      throw new Error('fetch failed');
    });
    await expect(withRetry(fn, { attempts: 3, sleepFn: noSleep })).rejects.toThrow('fetch failed');
    expect(fn).toHaveBeenCalledTimes(3);
  });
  it('throws a non-transient error at once', async () => {
    const fn = vi.fn(async () => {
      throw new Error('contract said no');
    });
    await expect(withRetry(fn, { sleepFn: noSleep })).rejects.toThrow('contract said no');
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('fundWithFriendbot', () => {
  it('retries a 503, then resolves', async () => {
    const f = vi.spyOn(globalThis, 'fetch');
    f.mockResolvedValueOnce(new Response('', { status: 503 })).mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await expect(fundWithFriendbot('https://friendbot.test', 'GABC', { sleepFn: noSleep })).resolves.toBeUndefined();
    expect(f).toHaveBeenCalledTimes(2);
    f.mockRestore();
  });
  it('fails a 400 at once and names the account', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 400 }));
    await expect(fundWithFriendbot('https://friendbot.test', 'GABC', { sleepFn: noSleep })).rejects.toThrow(/GABC.*HTTP 400/);
    expect(f).toHaveBeenCalledTimes(1);
    f.mockRestore();
  });
});

describe('errorText', () => {
  it('keeps the first line only', () => {
    expect(errorText(new Error('a\nb'))).toBe('a');
  });
});
