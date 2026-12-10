import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { parse as parseToml } from 'smol-toml';
import { fetchWithRetry, type FetchLike, type FetchResponseLike, type HttpOptions } from './horizon.ts';

/**
 * SEP-1 (stellar.toml) facts about the token, read from the issuer's
 * `home_domain`. Verified against stellar-protocol `ecosystem/sep-0001.md`
 * (commit f00668e4): the file lives at `https://DOMAIN/.well-known/stellar.toml`,
 * is at most 100 KB, and lists issued assets under `[[CURRENCIES]]` with
 * `code` and `issuer`.
 */
export interface Sep1Currency {
  code: string;
  issuer: string;
  name: string | null;
  status: string | null;
  isAssetAnchored: boolean | null;
  anchorAssetType: string | null;
  anchorAsset: string | null;
  attestationOfReserve: string | null;
  redemptionInstructions: string | null;
  /** SEP-8: every transfer needs the issuer's approval server. */
  regulated: boolean | null;
  approvalServer: string | null;
}

export interface Sep1Section {
  /**
   * - `ok`: the file lists this code + issuer under CURRENCIES.
   * - `not_listed`: the file exists but does not list this token (possible impersonation).
   * - `no_home_domain`: the issuer has no home domain.
   * - `fetch_failed` / `invalid`: the file could not be read or parsed.
   * - `skipped`: not checked (no fetch available).
   */
  status: 'ok' | 'not_listed' | 'no_home_domain' | 'fetch_failed' | 'invalid' | 'skipped';
  homeDomain: string | null;
  url: string | null;
  error: string | null;
  /** The issuer appears in the file's ACCOUNTS list. */
  issuerInAccounts: boolean | null;
  orgName: string | null;
  orgUrl: string | null;
  currency: Sep1Currency | null;
}

export const SEP1_MAX_BYTES = 100 * 1024;

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home', '.corp', '.test', '.invalid', '.example'];

/**
 * The home domain is set by the issuer, so treat it as untrusted: only public
 * DNS names, never an IP literal, a port, `localhost` or a private suffix.
 * (The web app runs the analyzer server-side, where this would be an SSRF.)
 */
export function publicHomeDomain(domain: string): string | null {
  const d = domain.trim().toLowerCase().replace(/\.$/, '');
  if (!HOSTNAME.test(d) || isIP(d) !== 0) return null;
  if (d === 'localhost' || PRIVATE_SUFFIXES.some((s) => d.endsWith(s))) return null;
  return d;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);

function record(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Pick this token out of a parsed stellar.toml. */
export function readSep1(toml: Record<string, unknown>, code: string, issuer: string): Omit<Sep1Section, 'homeDomain' | 'url' | 'error'> {
  const accounts = Array.isArray(toml['ACCOUNTS']) ? (toml['ACCOUNTS'] as unknown[]) : null;
  const doc = record(toml['DOCUMENTATION']);
  const currencies = Array.isArray(toml['CURRENCIES']) ? (toml['CURRENCIES'] as unknown[]).map(record).filter((c) => c !== null) : [];
  const c = currencies.find((x) => x['code'] === code && x['issuer'] === issuer) ?? null;
  return {
    status: c ? 'ok' : 'not_listed',
    issuerInAccounts: accounts ? accounts.includes(issuer) : null,
    orgName: str(doc?.['ORG_NAME']),
    orgUrl: str(doc?.['ORG_URL']),
    currency: c
      ? {
          code,
          issuer,
          name: str(c['name']),
          status: str(c['status']),
          isAssetAnchored: bool(c['is_asset_anchored']),
          anchorAssetType: str(c['anchor_asset_type']),
          anchorAsset: str(c['anchor_asset']),
          attestationOfReserve: str(c['attestation_of_reserve']),
          redemptionInstructions: str(c['redemption_instructions']),
          regulated: bool(c['regulated']),
          approvalServer: str(c['approval_server']),
        }
      : null,
  };
}

const empty = (status: Sep1Section['status'], homeDomain: string | null, url: string | null, error: string | null): Sep1Section => ({
  status,
  homeDomain,
  url,
  error,
  issuerInAccounts: null,
  orgName: null,
  orgUrl: null,
  currency: null,
});

/** Resolves a host name to its IP addresses. */
export type ResolveHost = (host: string) => Promise<string[]>;

/** The system resolver, every address (A and AAAA). */
export const systemResolveHost: ResolveHost = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

const NON_PUBLIC = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) NON_PUBLIC.addSubnet(net, prefix, 'ipv4');
// IPv4-mapped IPv6 (::ffff:a.b.c.d) is unwrapped below: a ::ffff:0:0/96 rule
// here would also match every plain IPv4 address in Node's BlockList.
for (const [net, prefix] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32]] as const) {
  NON_PUBLIC.addSubnet(net, prefix, 'ipv6');
}

/** An address the server must never fetch from (loopback, private, link-local, reserved). */
export function isNonPublicAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return isNonPublicAddress(mapped[1]!);
  const v = isIP(ip);
  if (v === 0) return true;
  if (v === 6 && /^::ffff:/i.test(ip)) return true; // hex-form mapped addresses: refuse rather than decode
  return NON_PUBLIC.check(ip, v === 4 ? 'ipv4' : 'ipv6');
}

/** Read at most `max` bytes of a body; null when it is larger. Streams when it can. */
async function readCapped(res: FetchResponseLike, max: number): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await res.text();
    return Buffer.byteLength(text, 'utf8') > max ? null : text;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Fetch and read the issuer's stellar.toml. Never throws. With `resolveHost`
 * the domain must resolve only to public addresses (the web app runs this
 * server-side). Errors are generic on purpose: they are shown to the caller.
 */
export async function checkSep1(
  fetchFn: FetchLike | null,
  homeDomain: string | null,
  code: string,
  issuer: string,
  http: HttpOptions = { timeoutMs: 8_000, retries: 1 },
  resolveHost: ResolveHost | null = null,
): Promise<Sep1Section> {
  if (!homeDomain) return empty('no_home_domain', null, null, null);
  const domain = publicHomeDomain(homeDomain);
  if (!domain) return empty('invalid', homeDomain, null, `home_domain "${homeDomain}" is not a public DNS name`);
  const url = `https://${domain}/.well-known/stellar.toml`;
  if (!fetchFn) return empty('skipped', homeDomain, url, null);
  if (resolveHost) {
    let addresses: string[];
    try {
      addresses = await resolveHost(domain);
    } catch {
      return empty('fetch_failed', homeDomain, url, 'the home domain does not resolve');
    }
    // A DNS answer can change between this check and the fetch; this stops the
    // plain case (a home domain pointed at an internal address), not rebinding.
    if (addresses.length === 0 || addresses.some(isNonPublicAddress)) {
      return empty('invalid', homeDomain, url, 'the home domain resolves to a non-public address');
    }
  }
  let text: string | null;
  try {
    // No redirects: the file must be served from the home domain itself.
    const res = await fetchWithRetry(fetchFn, url, { headers: { Accept: 'text/plain, application/toml' }, redirect: 'error' }, http);
    if (!res.ok) return empty('fetch_failed', homeDomain, url, `HTTP ${res.status}`);
    const length = Number(res.headers?.get('content-length'));
    if (Number.isFinite(length) && length > SEP1_MAX_BYTES) return empty('invalid', homeDomain, url, `larger than ${SEP1_MAX_BYTES} bytes`);
    text = await readCapped(res, SEP1_MAX_BYTES);
  } catch (e) {
    const timeout = e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError');
    return empty('fetch_failed', homeDomain, url, timeout ? 'timed out' : 'could not be fetched');
  }
  if (text === null) return empty('invalid', homeDomain, url, `larger than ${SEP1_MAX_BYTES} bytes`);
  let toml: Record<string, unknown>;
  try {
    toml = parseToml(text) as Record<string, unknown>;
  } catch (e) {
    return empty('invalid', homeDomain, url, `not valid TOML: ${(e instanceof Error ? e.message : String(e)).split('\n')[0]}`);
  }
  return { homeDomain, url, error: null, ...readSep1(toml, code, issuer) };
}
