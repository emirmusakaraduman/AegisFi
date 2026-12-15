#!/usr/bin/env node
/**
 * NAV watch (D17 groundwork): log how a market feed and an independent NAV
 * feed agree on MAINNET, so D17's thresholds are set from data, not guesses.
 *
 *   node scripts/testnet/src/nav-watch.ts [--interval 300] [--once] [--out file.jsonl]
 *   node scripts/testnet/src/nav-watch.ts --summary [--out file.jsonl]
 *   pnpm nav-watch
 *
 * READ ONLY. It simulates SEP-40 view calls on mainnet (`RPC_URL_MAINNET`):
 * nothing is signed, sent or deployed (the project deploys only to testnet;
 * mainnet is read, like the analyzer and the pool scan do).
 *
 * Feeds (docs/INTERFACES.md §27):
 * - market: Reflector's Stellar DEX feed, base USDC, 14 decimals, 300 s;
 * - NAV: RedStone's SEP-40 feed, base USD, 8 decimals, 12 h heartbeat for USTRY.
 * The market price is turned into USD with the NAV feed's USDC/USD price.
 *
 * Output: one JSON line per asset per round (nav-core.ts `NavSample`) in
 * `deployments/nav-watch.local.jsonl` (git-ignored). `--summary` prints the
 * per-asset spread, alert share and NAV cadence over the whole log.
 *
 * Exit codes: 0 ok, 1 an alert-level divergence in this round (--once),
 * 2 bad input or read failure.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Account, Contract, Keypair, Networks, StrKey, TransactionBuilder, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { DEFAULT_NAV_THRESHOLDS, compareToNav, divergenceBps, quoteValue, summarize, type NavSample, type Quote } from './nav-core.ts';
import { withRetry } from './retry.ts';
import { RPC_TIMEOUT_MS, sep40AssetScVal } from './soroban.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = join(HERE, '..', 'deployments', 'nav-watch.local.jsonl');

/** Mainnet defaults (read 2026-12-07, docs/INTERFACES.md §27). */
export const MAINNET_FEEDS = {
  market: 'CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M',
  nav: 'CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF',
  usdc: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
  assets: [
    { label: 'USTRY', address: 'CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR' },
    { label: 'CETES', address: 'CAL6ER2TI6CTRAY6BFXWNWA7WTYXUXTQCHUBCIBU5O6KM3HJFG6Z6VXV' },
  ],
};

/** The log is rotated to `<file>.1` (one older generation kept) when it grows past this. */
export const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024;
/** This many failed reads in a row: print an alert and exit 2 (a supervisor restarts or pages). */
export const DEFAULT_MAX_FAILURES = 5;

const USAGE = `Usage: node scripts/testnet/src/nav-watch.ts [--interval 300] [--once] [--summary] [--out file.jsonl] [--max-bytes ${DEFAULT_MAX_LOG_BYTES}] [--max-failures ${DEFAULT_MAX_FAILURES}]
Reads mainnet only (RPC_URL_MAINNET); signs nothing.
--max-bytes     rotate the log to <file>.1 past this size (default 5 MiB)
--max-failures  exit 2 with an alert after this many failed reads in a row (default ${DEFAULT_MAX_FAILURES})`;

/** Move `file` to `<file>.1` (replacing the older one) if it is larger than `maxBytes`. True if rotated. */
export function rotateIfLarge(file: string, maxBytes: number): boolean {
  try {
    if (statSync(file).size <= maxBytes) return false;
  } catch {
    return false; // no file yet
  }
  renameSync(file, `${file}.1`);
  return true;
}

/** Counts failed reads in a row; `tripped` once the limit is reached. */
export class FailureCounter {
  private n = 0;
  readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  ok(): void {
    this.n = 0;
  }
  fail(): number {
    return ++this.n;
  }
  get count(): number {
    return this.n;
  }
  get tripped(): boolean {
    return this.n >= this.limit;
  }
}

class MainnetReader {
  readonly server: rpc.Server;
  private readonly source = new Account(Keypair.random().publicKey(), '0');
  constructor(url: string) {
    this.server = new rpc.Server(url, { timeout: RPC_TIMEOUT_MS });
  }
  async view(id: string, fn: string, ...args: xdr.ScVal[]): Promise<unknown> {
    const tx = new TransactionBuilder(this.source, { fee: '100', networkPassphrase: Networks.PUBLIC })
      .addOperation(new Contract(id).call(fn, ...args))
      .setTimeout(30)
      .build();
    const sim = await withRetry(() => this.server.simulateTransaction(tx));
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${id.slice(0, 8)}.${fn}: ${String(sim.error).split('\n')[0]!.slice(0, 160)}`);
    return sim.result ? scValToNative(sim.result.retval) : null;
  }
  async quote(oracle: string, decimals: number, asset: string): Promise<Quote | null> {
    const v = (await this.view(oracle, 'lastprice', sep40AssetScVal({ kind: 'stellar', address: asset }))) as { price?: bigint; timestamp?: bigint } | null;
    return v && v.price !== undefined ? { price: BigInt(v.price), timestamp: Number(v.timestamp), decimals } : null;
  }
}

/** One round: a sample per asset. */
export async function sampleRound(r: MainnetReader, feeds = MAINNET_FEEDS): Promise<NavSample[]> {
  const latest = await r.server.getLatestLedger();
  const at = Number((latest as unknown as { closeTime?: string | number }).closeTime ?? Math.floor(Date.now() / 1000));
  const [marketDec, navDec] = (await Promise.all([r.view(feeds.market, 'decimals'), r.view(feeds.nav, 'decimals')])).map(Number) as [number, number];
  const usdcQuote = await r.quote(feeds.nav, navDec, feeds.usdc).catch(() => null);
  const usdc = usdcQuote ? quoteValue(usdcQuote) : 1;
  const out: NavSample[] = [];
  for (const a of feeds.assets) {
    const [m, n] = await Promise.all([r.quote(feeds.market, marketDec, a.address).catch(() => null), r.quote(feeds.nav, navDec, a.address).catch(() => null)]);
    const market = m ? quoteValue(m) * usdc : null;
    const nav = n ? quoteValue(n) : null;
    out.push({ at, asset: a.address, label: a.label, market, marketTs: m?.timestamp ?? null, nav, navTs: n?.timestamp ?? null, divergenceBps: market !== null && nav !== null ? divergenceBps(market, nav) : null });
  }
  return out;
}

function line(s: NavSample): string {
  const c = compareToNav(s.market !== null ? { value: s.market, timestamp: s.marketTs! } : null, s.nav !== null ? { value: s.nav, timestamp: s.navTs! } : null, s.at);
  const d = c.divergenceBps === null ? '   n/a' : `${c.divergenceBps > 0 ? '+' : ''}${c.divergenceBps} bps`;
  return `  ${s.label.padEnd(6)} market ${s.market?.toFixed(6) ?? 'none'}  NAV ${s.nav?.toFixed(6) ?? 'none'} (${c.navAgeSecs ?? '-'} s old)  ${d}  ${c.verdict}`;
}

function readLog(file: string): NavSample[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((l) => {
      // A torn last line (the process died mid-append) is skipped, not fatal.
      try {
        return [JSON.parse(l) as NavSample];
      } catch {
        return [];
      }
    });
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      interval: { type: 'string', default: '300' },
      once: { type: 'boolean', default: false },
      summary: { type: 'boolean', default: false },
      out: { type: 'string' },
      'max-bytes': { type: 'string', default: String(DEFAULT_MAX_LOG_BYTES) },
      'max-failures': { type: 'string', default: String(DEFAULT_MAX_FAILURES) },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const out = values.out ?? DEFAULT_OUT;
  if (values.summary) {
    const rows = summarize(readLog(out));
    if (rows.length === 0) process.stdout.write(`No samples in ${out}\n`);
    for (const s of rows) {
      const span = s.firstAt !== null && s.lastAt !== null ? ((s.lastAt - s.firstAt) / 3600).toFixed(1) : '0';
      process.stdout.write(
        `${s.label}: ${s.samples} samples over ${span} h, ${s.compared} compared; divergence ${s.minDivergenceBps} … ${s.maxDivergenceBps} bps, p95 |d| ${s.p95AbsDivergenceBps} bps; ` +
          `≥ ${DEFAULT_NAV_THRESHOLDS.warnBps} bps ${pct(s.warnShare)}, ≥ ${DEFAULT_NAV_THRESHOLDS.alertBps} bps ${pct(s.alertShare)}; NAV updates ${s.navUpdates}, widest gap ${s.navMaxGapSecs ?? '-'} s, oldest seen ${s.navMaxAgeSecs ?? '-'} s\n`,
      );
    }
    return 0;
  }
  const interval = Number(values.interval);
  if (!Number.isInteger(interval) || interval < 60) {
    process.stderr.write(`--interval must be an integer ≥ 60\n${USAGE}\n`);
    return 2;
  }
  const maxBytes = Number(values['max-bytes']);
  const maxFailures = Number(values['max-failures']);
  if (!Number.isInteger(maxBytes) || maxBytes < 1024 || !Number.isInteger(maxFailures) || maxFailures < 1) {
    process.stderr.write(`--max-bytes must be an integer >= 1024 and --max-failures an integer >= 1\n${USAGE}\n`);
    return 2;
  }
  const url = process.env['RPC_URL_MAINNET'];
  if (!url) {
    process.stderr.write('RPC_URL_MAINNET is not set\n');
    return 2;
  }
  const reader = new MainnetReader(url);
  const net = await reader.server.getNetwork();
  if (net.passphrase !== Networks.PUBLIC) {
    process.stderr.write(`${url} is not mainnet\n`);
    return 2;
  }
  for (const id of [MAINNET_FEEDS.market, MAINNET_FEEDS.nav]) if (!StrKey.isValidContract(id)) return 2;
  mkdirSync(dirname(out), { recursive: true });
  const failures = new FailureCounter(maxFailures);
  for (;;) {
    let alert = false;
    try {
      const samples = await sampleRound(reader);
      failures.ok();
      rotateIfLarge(out, maxBytes);
      appendFileSync(out, samples.map((s) => JSON.stringify(s)).join('\n') + '\n');
      process.stdout.write(`${new Date(samples[0]!.at * 1000).toISOString()}  mainnet, read only\n${samples.map(line).join('\n')}\n`);
      alert = samples.some((s) => compareToNav(s.market !== null ? { value: s.market, timestamp: s.marketTs! } : null, s.nav !== null ? { value: s.nav, timestamp: s.navTs! } : null, s.at).verdict === 'alert');
    } catch (e) {
      process.stderr.write(`nav-watch: read failed (${failures.fail()} in a row): ${e instanceof Error ? e.message : String(e)}\n`);
      if (values.once) return 2;
      if (failures.tripped) {
        process.stderr.write(`nav-watch: ALERT: ${failures.count} reads in a row failed; the NAV divergence is no longer being watched. Check RPC_URL_MAINNET and the network. Exiting.\n`);
        return 2;
      }
    }
    if (values.once) return alert ? 1 : 0;
    await sleep(interval * 1000);
  }
}

function pct(x: number | null): string {
  return x === null ? '-' : `${(x * 100).toFixed(1)}%`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`nav-watch: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(2);
    },
  );
}
