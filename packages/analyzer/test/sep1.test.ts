import { describe, expect, it } from 'vitest';
import { keysToReach } from '../src/analyze.ts';
import { evaluateWarnings, type CheckFacts } from '../src/checks.ts';
import { DEFAULT_THRESHOLDS } from '../src/config.ts';
import { HorizonError, fetchWithRetry, type FetchLike } from '../src/horizon.ts';
import { SEP1_MAX_BYTES, checkSep1, isNonPublicAddress, publicHomeDomain, readSep1, type Sep1Section } from '../src/sep1.ts';
import { USTRY_ISSUER, fakeFetch, jsonResponse, textResponse } from './fixtures.ts';

// Shape of Etherfuse's stellar.toml (fetched 2026-12-05), trimmed.
const TOML = `
ACCOUNTS = ["${USTRY_ISSUER}"]
NETWORK_PASSPHRASE = "Public Global Stellar Network ; September 2015"

[DOCUMENTATION]
ORG_NAME = "Etherfuse"
ORG_URL = "https://etherfuse.com"

[[CURRENCIES]]
code = "USTRY"
issuer = "${USTRY_ISSUER}"
name = "Etherfuse USTRY"
desc = """multi
line"""
is_asset_anchored = true
anchor_asset_type = "bond"
anchor_asset = "US Treasury Notes"
status = "live"
attestation_of_reserve = "https://etherfuse.com/resources/proof-of-reserves#ustry"
redemption_instructions = "Go to app.etherfuse.com"

[[CURRENCIES]]
code = "CETES"
issuer = "${USTRY_ISSUER}"
regulated = true
approval_server = "https://approve.example"
`;

const noSleep = { sleep: async () => {} };

describe('SEP-1', () => {
  it('accepts only public DNS names as home domains', () => {
    expect(publicHomeDomain('Etherfuse.com.')).toBe('etherfuse.com');
    for (const bad of ['localhost', '127.0.0.1', '10.0.0.1', '[::1]', 'evil.com:8080', 'printer.local', 'x.internal', 'a b.com', 'nodot', 'http://x.com']) {
      expect(publicHomeDomain(bad)).toBeNull();
    }
  });

  it('refuses home domains that resolve to non-public addresses', async () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', 'nonsense']) {
      expect(isNonPublicAddress(ip)).toBe(true);
    }
    for (const ip of ['104.18.1.1', '8.8.8.8', '2606:4700::1111']) expect(isNonPublicAddress(ip)).toBe(false);
    let fetched = 0;
    const f: FetchLike = async () => (fetched++, textResponse(200, TOML));
    const http = { ...noSleep, retries: 0 };
    expect(await checkSep1(f, 'evil.com', 'USTRY', USTRY_ISSUER, http, async () => ['93.184.216.34', '10.0.0.5'])).toMatchObject({ status: 'invalid', error: expect.stringMatching(/non-public/) });
    expect(await checkSep1(f, 'evil.com', 'USTRY', USTRY_ISSUER, http, async () => { throw new Error('ENOTFOUND internal-detail'); })).toMatchObject({ status: 'fetch_failed', error: 'the home domain does not resolve' });
    expect(fetched).toBe(0);
    expect((await checkSep1(f, 'etherfuse.com', 'USTRY', USTRY_ISSUER, http, async () => ['104.18.1.1'])).status).toBe('ok');
    expect(fetched).toBe(1);
  });

  it('stops reading a streamed body past the size limit and hides fetch error details', async () => {
    const http = { ...noSleep, retries: 0 };
    let cancelled = false;
    const chunk = new Uint8Array(16 * 1024).fill(0x61);
    let sent = 0;
    const streamed: FetchLike = async () => ({
      ...textResponse(200, ''),
      text: async () => { throw new Error('text() must not be used when a stream exists'); },
      body: {
        getReader: () => ({
          read: async () => (sent++ < 1_000 ? { done: false, value: chunk } : { done: true }),
          cancel: async () => { cancelled = true; },
        }),
      },
    });
    expect((await checkSep1(streamed, 'a.com', 'USTRY', USTRY_ISSUER, http)).status).toBe('invalid');
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(10);
    const leaky: FetchLike = async () => { throw new Error('connect ECONNREFUSED 10.0.0.7:443'); };
    expect(await checkSep1(leaky, 'a.com', 'USTRY', USTRY_ISSUER, http)).toMatchObject({ status: 'fetch_failed', error: 'could not be fetched' });
  });

  it('reads the currency, org and accounts from a parsed file', async () => {
    const f = fakeFetch(() => textResponse(200, TOML));
    const s = await checkSep1(f.fetch, 'etherfuse.com', 'USTRY', USTRY_ISSUER);
    expect(f.calls[0]!.href).toBe('https://etherfuse.com/.well-known/stellar.toml');
    expect(s).toMatchObject({ status: 'ok', issuerInAccounts: true, orgName: 'Etherfuse', orgUrl: 'https://etherfuse.com', error: null });
    expect(s.currency).toMatchObject({ code: 'USTRY', anchorAssetType: 'bond', attestationOfReserve: expect.stringContaining('proof-of-reserves'), regulated: null });
    expect((await checkSep1(f.fetch, 'etherfuse.com', 'OTHER', USTRY_ISSUER)).status).toBe('not_listed');
  });

  it('never throws: missing domain, bad domain, HTTP errors, oversize and bad TOML', async () => {
    expect((await checkSep1(null, null, 'USTRY', USTRY_ISSUER)).status).toBe('no_home_domain');
    expect(await checkSep1(null, '127.0.0.1', 'USTRY', USTRY_ISSUER)).toMatchObject({ status: 'invalid', url: null });
    expect((await checkSep1(null, 'etherfuse.com', 'USTRY', USTRY_ISSUER)).status).toBe('skipped');
    const http = { ...noSleep, retries: 0 };
    expect(await checkSep1(fakeFetch(() => textResponse(404, 'no')).fetch, 'a.com', 'USTRY', USTRY_ISSUER, http)).toMatchObject({ status: 'fetch_failed', error: 'HTTP 404' });
    const big = textResponse(200, 'x');
    const huge: FetchLike = async () => ({ ...big, headers: { get: (n: string) => (n === 'content-length' ? String(SEP1_MAX_BYTES + 1) : null) } });
    expect((await checkSep1(huge, 'a.com', 'USTRY', USTRY_ISSUER, http)).status).toBe('invalid');
    expect((await checkSep1(fakeFetch(() => textResponse(200, 'a'.repeat(SEP1_MAX_BYTES + 1))).fetch, 'a.com', 'USTRY', USTRY_ISSUER, http)).status).toBe('invalid');
    expect(await checkSep1(fakeFetch(() => textResponse(200, 'not = = toml')).fetch, 'a.com', 'USTRY', USTRY_ISSUER, http)).toMatchObject({ status: 'invalid', error: expect.stringMatching(/^not valid TOML/) });
    const throws: FetchLike = async () => {
      throw new TypeError('fetch failed: redirect mode is set to error');
    };
    expect((await checkSep1(throws, 'a.com', 'USTRY', USTRY_ISSUER, http)).status).toBe('fetch_failed');
    // Redirects are refused.
    let redirect: string | undefined;
    await checkSep1(async (_u, init) => ((redirect = init?.redirect), textResponse(200, TOML)), 'a.com', 'USTRY', USTRY_ISSUER, http);
    expect(redirect).toBe('error');
  });

  it('turns SEP-1 facts into findings', () => {
    const base = { token: {}, issuer: null, markets: { pairs: [] }, priceSource: {}, plannedSetup: { referenceNavUsd: 1 } } as unknown as CheckFacts;
    const codes = (sep1: Sep1Section | null) => evaluateWarnings({ ...base, sep1 }, DEFAULT_THRESHOLDS).map((w) => w.code);
    const parsed = (code: string) => ({ homeDomain: 'a.com', url: 'https://a.com/.well-known/stellar.toml', error: null, ...readSep1({ ACCOUNTS: [], CURRENCIES: [{ code, issuer: USTRY_ISSUER, regulated: code === 'REG' }] }, code, USTRY_ISSUER) });
    expect(codes(parsed('USTRY'))).toEqual(['SEP1_NO_ATTESTATION', 'SEP1_ISSUER_NOT_IN_ACCOUNTS']);
    expect(codes(parsed('REG'))).toContain('SEP8_REGULATED');
    expect(codes({ ...parsed('USTRY'), status: 'not_listed', currency: null })).toEqual(['SEP1_UNVERIFIED']);
    expect(codes(null)).toEqual([]);
  });
});

describe('issuer key control', () => {
  it('counts the fewest keys that reach a threshold', () => {
    expect(keysToReach([1, 1], 2)).toBe(2);
    expect(keysToReach([1, 1], 1)).toBe(1);
    expect(keysToReach([0, 2, 1], 0)).toBe(1); // a signature is always needed
    expect(keysToReach([0], 0)).toBeNull(); // master weight 0, no signers: locked
    expect(keysToReach([1, 1, 1], 5)).toBeNull();
    expect(keysToReach([3, 1, 1, 1], 4)).toBe(2);
  });
});

describe('fetchWithRetry', () => {
  it('retries 5xx and 429, then returns the last answer', async () => {
    let n = 0;
    const flaky: FetchLike = async () => (++n < 3 ? jsonResponse(503, {}) : jsonResponse(200, { ok: 1 }));
    expect((await fetchWithRetry(flaky, 'https://h', {}, noSleep)).status).toBe(200);
    expect(n).toBe(3);
    n = 0;
    const always: FetchLike = async () => (n++, jsonResponse(429, {}));
    expect((await fetchWithRetry(always, 'https://h', {}, { ...noSleep, retries: 1 })).status).toBe(429);
    expect(n).toBe(2);
  });

  it('does not retry other 4xx, and reports timeouts as HorizonError', async () => {
    let n = 0;
    const missing: FetchLike = async () => (n++, jsonResponse(404, {}));
    expect((await fetchWithRetry(missing, 'https://h', {}, noSleep)).status).toBe(404);
    expect(n).toBe(1);
    const slow: FetchLike = async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    };
    const err = await fetchWithRetry(slow, 'https://h', {}, { ...noSleep, timeoutMs: 10 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HorizonError);
    expect((err as Error).message).toBe('Timed out after 10 ms: https://h');
    // A real fetch that hangs is cut off by the timeout signal.
    const hang: FetchLike = (_u, init) => new Promise((_r, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
    await expect(fetchWithRetry(hang, 'https://h', {}, { ...noSleep, timeoutMs: 20, retries: 0 })).rejects.toThrow(/Timed out after 20 ms/);
  });
});
