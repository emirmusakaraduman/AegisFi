#!/usr/bin/env node
/**
 * One-shot status check of the AegisFi adapter and its Blend pool on TESTNET.
 *
 *   node scripts/testnet/src/status.ts [--adapter C...] [--pool C...] [--backstop C...] [--out status.json]
 *   pnpm status   (root)
 *
 * Reads only (simulation and getLedgerEntries); signs nothing. Checks what the
 * review asked a monitor to watch: the price Blend sees vs the source and the
 * ref (cap, hard band, lower band, window fallback, staleness, None), queued
 * config / source / guardian changes and a pending admin, pauses, storage TTLs,
 * the pool's oracle, status, reserves, B_max and backstop threshold.
 * It runs once and exits; `pnpm monitor` (monitor.ts) polls continuously and alerts.
 *
 * Exit codes: 0 no alert, 1 at least one alert, 2 bad input or read failure.
 * Defaults come from `.env` (AEGIS_ADAPTER_ID, AEGIS_POOL_ID) and the backstop
 * from `scripts/testnet/deployments/testnet.local.json` when it belongs to the pool.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Address, Contract, StrKey, xdr } from '@stellar/stellar-sdk';
import { HorizonClient, deriveSacAddress, parseClassicAsset, type ClassicAsset } from '@aegisfi/analyzer';
import { backstopThresholdMet, u32 } from './blend.ts';
import { Soroban, instanceWasmHash, sep40AssetScVal, testnetSettings } from './soroban.ts';
import {
  DEFAULT_STATUS_THRESHOLDS,
  evaluateStatus,
  statusSummary,
  type AdapterConfigView,
  type AssetStatusInput,
  type GuardLimit,
  type PoolReserveInput,
  type PoolStatusInput,
  type PriceRecord,
  type StatusSnapshot,
} from './status-checks.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_FILE = join(HERE, '..', 'deployments', 'testnet.local.json');

/** Blend `ReserveData` rates carry 12 decimals (pool/src/storage.rs @ 0bf9b74). */
const SCALAR_12 = 10n ** 12n;

/** Source records read for the drop and gap checks (the adapter's own window reads 12). */
export const SOURCE_HISTORY_RECORDS = 12;
/** Market volume window for the D12 volume check. */
export const MARKET_WINDOW_SECS = 3_600;

/** A watched market: `base` is the asset, `counter` a USD-valued quote (USDC). */
export interface MarketSpec {
  base: ClassicAsset;
  counter: ClassicAsset;
}

/**
 * `AEGIS_MONITOR_MARKETS`: `LABEL=CODE:ISSUER/CODE:ISSUER`, comma-separated,
 * the label being the token's `symbol()` as the status report shows it. The
 * counter must be a USD stablecoin: its volume is read as USD.
 */
export function parseMarkets(raw: string | undefined): Map<string, MarketSpec> {
  const out = new Map<string, MarketSpec>();
  for (const part of (raw ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const eq = part.indexOf('=');
    const slash = part.indexOf('/', eq);
    if (eq <= 0 || slash < 0) throw new Error(`AEGIS_MONITOR_MARKETS: expected LABEL=CODE:ISSUER/CODE:ISSUER, got "${part}"`);
    out.set(part.slice(0, eq).trim(), { base: parseClassicAsset(part.slice(eq + 1, slash)), counter: parseClassicAsset(part.slice(slash + 1)) });
  }
  return out;
}

/**
 * Volume-weighted price of a trade-aggregation window (Σ counter volume / Σ base
 * volume), the trade count and the counter volume. Price 0 when nothing traded (always under the trade minimum).
 */
export function marketPegPrice(
  aggs: { trade_count: string | number; base_volume: string; counter_volume: string }[],
  windowSecs: number,
): { price: number; trades: number; volumeUsd: number; windowSecs: number } {
  let base = 0;
  let counter = 0;
  let trades = 0;
  for (const a of aggs) {
    base += Number(a.base_volume) || 0;
    counter += Number(a.counter_volume) || 0;
    trades += Number(a.trade_count) || 0;
  }
  return { price: base > 0 ? counter / base : 0, trades, volumeUsd: counter, windowSecs };
}

/** The source's XLM price must be this fresh to price USDC through the USDC/XLM market. */
export const PEG_XLM_MAX_AGE_SECS = 3_600;

/** Thin-market window (g): volume of the last 30 minutes. */
export const RECENT_WINDOW_SECS = 1_800;

/**
 * Sum of a window of Horizon trade aggregations: USD volume (counter) and
 * trade count over the whole window, and the USD volume of buckets that start
 * in the last `RECENT_WINDOW_SECS` before `endMs` (when given).
 */
export function marketVolume(
  aggs: { timestamp?: string | number; trade_count: string | number; counter_volume: string }[],
  windowSecs: number,
  endMs?: number,
): { volumeUsd: number; trades: number; windowSecs: number; recentVolumeUsd?: number; recentSecs?: number } {
  let volumeUsd = 0;
  let trades = 0;
  let recent = 0;
  const since = endMs === undefined ? null : endMs - RECENT_WINDOW_SECS * 1000;
  for (const a of aggs) {
    const v = Number(a.counter_volume) || 0;
    volumeUsd += v;
    trades += Number(a.trade_count) || 0;
    if (since !== null && Number(a.timestamp) >= since) recent += v;
  }
  return endMs === undefined ? { volumeUsd, trades, windowSecs } : { volumeUsd, trades, windowSecs, recentVolumeUsd: recent, recentSecs: RECENT_WINDOW_SECS };
}

/** An independent NAV feed on the same network (SEP-40), and per label the asset it prices. */
export interface NavFeedSpec {
  oracle: string;
  /** Label → asset address on the NAV feed; a label not listed uses the token itself. */
  assets: Map<string, string>;
}

/** `AEGIS_NAV_ORACLE` (C...) and optional `AEGIS_NAV_ASSETS=LABEL=C...,…`. */
export function parseNavFeed(oracle: string | undefined, assets: string | undefined): NavFeedSpec | undefined {
  if (!oracle) return undefined;
  if (!StrKey.isValidContract(oracle)) throw new Error('AEGIS_NAV_ORACLE must be a contract address (C...)');
  const map = new Map<string, string>();
  for (const part of (assets ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const [label, id] = part.split('=').map((x) => x.trim());
    if (!label || !id || !StrKey.isValidContract(id)) throw new Error(`AEGIS_NAV_ASSETS: expected LABEL=C..., got "${part}"`);
    map.set(label, id);
  }
  return { oracle, assets: map };
}

export interface SnapshotOptions {
  /** The pool guard, for its queued pool-admin move. */
  guardId?: string | null | undefined;
  /** Markets to read volume from (by label), and the Horizon to read them on. */
  markets?: Map<string, MarketSpec> | undefined;
  /** Fixed assets (USDC) priced on an independent market in another USD stablecoin, by label (AEGIS_MONITOR_PEG_MARKETS). */
  pegMarkets?: Map<string, MarketSpec> | undefined;
  horizon?: HorizonClient | undefined;
  /** An independent NAV feed to cross-check Guarded sources against (D17 groundwork). */
  navFeed?: NavFeedSpec | undefined;
}

const USAGE = `Usage: node scripts/testnet/src/status.ts [options]
  --adapter <C...>   adapter contract (default: AEGIS_ADAPTER_ID)
  --pool <C...>      Blend pool using it (default: AEGIS_POOL_ID; "none" skips the pool)
  --backstop <C...>  backstop holding the pool's LP (default: from the deployment state, if it is this pool's)
  --guard <C...>     the pool guard (default: AEGIS_POOL_GUARD_ID or the deployment state)
Market volume (D12): AEGIS_MONITOR_MARKETS=LABEL=CODE:ISSUER/CODE:ISSUER,... read on HORIZON_URL.
Independent peg price (D2): AEGIS_MONITOR_PEG_MARKETS=USDC=CODE:ISSUER/CODE:ISSUER,... (the counter is another USD stablecoin, or "native": USDC/XLM priced in USD by the source's XLM).
NAV cross-check (D17 groundwork): AEGIS_NAV_ORACLE=C... (SEP-40 on this network), AEGIS_NAV_ASSETS=LABEL=C...,...
  --out <file>       write the JSON report (schema aegisfi.status-report 1.0.0)
  --json             print the JSON report instead of the summary
Exit codes: 0 no alert, 1 at least one alert, 2 bad input or read failure.`;

type Raw = Record<string, unknown>;

export function asConfig(v: unknown): AdapterConfigView | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Raw;
  const mode = Array.isArray(o['mode']) ? String(o['mode'][0]) : String(o['mode']);
  return {
    mode: mode === 'Fixed' ? 'Fixed' : 'Guarded',
    ref_price: BigInt(o['ref_price'] as bigint),
    cap_bps: Number(o['cap_bps']),
    hard_band_bps: Number(o['hard_band_bps']),
    low_band_bps: Number(o['low_band_bps']),
    window_secs: Number(o['window_secs']),
    max_age_secs: Number(o['max_age_secs']),
    max_ref_step_bps: Number(o['max_ref_step_bps']),
    // Adapters from before D13 have no field: their step interval is a fixed day.
    min_ref_interval_secs: Number(o['min_ref_interval_secs'] ?? 86_400),
    // D17: NavAsset::Off decodes as ['Off'], Feed(asset) as ['Feed', asset]; absent before D17.
    ...(o['nav_asset'] === undefined
      ? {}
      : {
          nav:
            Array.isArray(o['nav_asset']) && o['nav_asset'][0] === 'Feed'
              ? { disagree_bps: Number(o['disagree_bps']), confirm_secs: Number(o['confirm_secs']), nav_max_age_secs: Number(o['nav_max_age_secs']), fallback_secs: o['fallback_secs'] === undefined ? 0 : Number(o['fallback_secs']) }
              : null,
        }),
  };
}

export function asPrice(v: unknown): PriceRecord | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Raw;
  return { price: BigInt(o['price'] as bigint), timestamp: Number(o['timestamp']) };
}

function asQueuedAddress(v: unknown): { address: string; eta: number } | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Raw;
  return { address: String(o['address']), eta: Number(o['eta']) };
}

function persistentKey(contract: string, name: string, arg: xdr.ScVal): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contract).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), arg]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

async function liveUntil(soroban: Soroban, key: xdr.LedgerKey): Promise<number | null> {
  const res = await soroban.server.getLedgerEntries(key);
  return res.entries[0]?.liveUntilLedgerSeq ?? null;
}

async function label(soroban: Soroban, token: string): Promise<string> {
  try {
    const symbol = await soroban.view(token, 'symbol');
    return typeof symbol === 'string' && symbol ? symbol : token.slice(0, 8);
  } catch {
    return token.slice(0, 8);
  }
}

export async function readSnapshot(soroban: Soroban, adapterId: string, poolId: string | null, backstopId: string | null, opts: SnapshotOptions = {}): Promise<StatusSnapshot> {
  const latest = await soroban.server.getLatestLedger();
  const ledger = { sequence: latest.sequence, timestamp: Number((latest as unknown as { closeTime?: string | number }).closeTime ?? Math.floor(Date.now() / 1000)) };

  const instance = await soroban.server.getLedgerEntries(new Contract(adapterId).getFootprint());
  const instanceEntry = instance.entries[0];
  if (!instanceEntry) throw new Error(`No contract at ${adapterId}`);
  const wasm = instanceWasmHash(JSON.parse(JSON.stringify(instanceEntry.val)));
  const codeLiveUntil = wasm ? await liveUntil(soroban, xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasm, 'hex') }))) : null;

  const [decimals, admin, pendingAdmin, guardian, queuedGuardian, source, queuedSource, assetsRaw, refUpdater, queuedRefUpdater, navOracle, queuedNavOracle] = await Promise.all([
    soroban.view(adapterId, 'decimals'),
    soroban.view(adapterId, 'admin'),
    soroban.view(adapterId, 'pending_admin'),
    soroban.view(adapterId, 'guardian'),
    soroban.view(adapterId, 'queued_guardian'),
    soroban.view(adapterId, 'source_oracle'),
    soroban.view(adapterId, 'queued_source_oracle'),
    soroban.view(adapterId, 'assets'),
    // D13/D16 views; an older adapter wasm has no queued_ref_updater.
    soroban.view(adapterId, 'ref_updater').catch(() => undefined),
    soroban.view(adapterId, 'queued_ref_updater').catch(() => undefined),
    // D17 views; an adapter from before D17 has neither.
    soroban.view(adapterId, 'nav_oracle').catch(() => undefined),
    soroban.view(adapterId, 'queued_nav_oracle').catch(() => undefined),
  ]);
  const sourceId = String(source);
  let sourceDecimals: number | null = null;
  try {
    sourceDecimals = Number(await soroban.view(sourceId, 'decimals'));
  } catch {
    sourceDecimals = null;
  }
  const navDecimals = opts.navFeed
    ? await soroban.view(opts.navFeed.oracle, 'decimals').then(
        (v) => Number(v),
        () => null,
      )
    : null;
  const sourceResolutionSecs = await soroban.view(sourceId, 'resolution').then(
    (v) => Number(v),
    () => null,
  );

  // Adapter assets, plus any pool reserve the adapter does not know (D3 check).
  const configured = (assetsRaw as unknown[]).map((x) => (Array.isArray(x) && x[0] === 'Stellar' ? String(x[1]) : null)).filter((x): x is string => x !== null);
  let poolList: string[] = [];
  let poolConfig: Raw | null = null;
  if (poolId) {
    [poolConfig, poolList] = (await Promise.all([soroban.view(poolId, 'get_config'), soroban.view(poolId, 'get_reserve_list')])) as [Raw, string[]];
  }
  const all = [...new Set([...configured, ...poolList])];
  const labels = new Map(await Promise.all(all.map(async (t) => [t, await label(soroban, t)] as const)));

  const assets: AssetStatusInput[] = await Promise.all(
    all.map(async (token) => {
      const asset = sep40AssetScVal({ kind: 'stellar', address: token });
      const [config, queued, refStepAt, adapterPrice, configLive, lastGood] = await Promise.all([
        soroban.view(adapterId, 'asset_config', asset),
        soroban.view(adapterId, 'queued_asset_config', asset),
        soroban.view(adapterId, 'ref_step_at', asset),
        soroban.view(adapterId, 'lastprice', asset),
        liveUntil(soroban, persistentKey(adapterId, 'Config', asset)),
        soroban.view(adapterId, 'last_good_price', asset).catch(() => undefined),
      ]);
      const cfg = asConfig(config);
      let sourcePrice: PriceRecord | null | undefined;
      let sourceHistory: PriceRecord[] | null | undefined;
      let market: AssetStatusInput['market'];
      let sourceError: string | null = null;
      // Fixed assets too: the adapter never reads them, the peg check does (D2).
      if (cfg) {
        try {
          sourcePrice = asPrice(await soroban.view(sourceId, 'lastprice', asset));
        } catch (e) {
          sourceError = e instanceof Error ? e.message.slice(0, 200) : String(e);
          sourcePrice = null;
        }
      }
      // D12/D3: the source's recent records (Guarded only: the drop and gap checks).
      if (cfg?.mode === 'Guarded' && !sourceError) {
        sourceHistory = await soroban.view(sourceId, 'prices', asset, u32(SOURCE_HISTORY_RECORDS)).then(
          (v) => (Array.isArray(v) ? v.map(asPrice).filter((r): r is PriceRecord => r !== null) : null),
          () => null,
        );
      }
      let nav: AssetStatusInput['nav'];
      if (cfg?.mode === 'Guarded' && !opts.navFeed && cfg.nav && typeof navOracle === 'string') {
        // D17: the adapter's own NAV read, already in the adapter's decimals.
        nav = await soroban.view(adapterId, 'nav_price', asset).then(
          (v) => {
            const r = asPrice(v);
            return r ? { value: Number(r.price) / 10 ** Number(decimals), timestamp: r.timestamp } : null;
          },
          () => null,
        );
      } else if (cfg?.mode === 'Guarded' && opts.navFeed && navDecimals !== null) {
        const navAsset = opts.navFeed.assets.get(labels.get(token) ?? token) ?? token;
        nav = await soroban.view(opts.navFeed.oracle, 'lastprice', sep40AssetScVal({ kind: 'stellar', address: navAsset })).then(
          (v) => {
            const r = asPrice(v);
            return r ? { value: Number(r.price) / 10 ** navDecimals, timestamp: r.timestamp } : null;
          },
          () => null,
        );
      }
      const spec = opts.markets?.get(labels.get(token) ?? token);
      if (spec && opts.horizon) {
        const end = Date.now();
        market = await opts.horizon
          .getTradeAggregations({ base: spec.base, counter: spec.counter, startTimeMs: end - MARKET_WINDOW_SECS * 1000, endTimeMs: end, resolutionMs: 60_000 })
          .then(
            (aggs) => marketVolume(aggs, MARKET_WINDOW_SECS, end),
            () => null,
          );
      }
      let pegMarket: AssetStatusInput['pegMarket'];
      const pegSpec = cfg?.mode === 'Fixed' ? opts.pegMarkets?.get(labels.get(token) ?? token) : undefined;
      if (pegSpec && opts.horizon) {
        const end = Date.now();
        // A native counter (USDC/XLM, the deep market) gives XLM per USDC: multiply by the source's USD price of XLM to get USD per USDC.
        // The USDC leg is the market's; the XLM leg is the source's, so a push on the source's XLM shows up as a USDC move: judge both.
        const viaXlm = pegSpec.counter.kind === 'native';
        let xlmUsd: number | null = null;
        if (viaXlm && sourceDecimals !== null) {
          const xlm = sep40AssetScVal({ kind: 'stellar', address: deriveSacAddress({ kind: 'native' }, soroban.passphrase) });
          xlmUsd = await soroban.view(sourceId, 'lastprice', xlm).then(
            (v) => {
              const r = asPrice(v);
              return r && ledger.timestamp - r.timestamp <= PEG_XLM_MAX_AGE_SECS ? Number(r.price) / 10 ** sourceDecimals! : null;
            },
            () => null,
          );
        }
        pegMarket = await opts.horizon
          .getTradeAggregations({ base: pegSpec.base, counter: pegSpec.counter, startTimeMs: end - MARKET_WINDOW_SECS * 1000, endTimeMs: end, resolutionMs: 300_000 })
          .then(
            (aggs) => {
              const m = marketPegPrice(aggs, MARKET_WINDOW_SECS);
              if (!viaXlm) return m;
              return xlmUsd !== null && xlmUsd > 0 ? { ...m, price: m.price * xlmUsd, xlmUsd } : null;
            },
            () => null,
          );
      }
      const q = queued && typeof queued === 'object' ? (queued as Raw) : null;
      return {
        asset: token,
        label: labels.get(token) ?? token,
        config: cfg,
        queued: q ? { config: asConfig(q['config'])!, eta: Number(q['eta']) } : null,
        refStepAt: refStepAt === null || refStepAt === undefined ? null : Number(refStepAt),
        adapterPrice: asPrice(adapterPrice),
        sourcePrice,
        sourceError,
        sourceHistory,
        market,
        pegMarket,
        nav,
        configLiveUntil: cfg ? configLive : null,
        lastGood: lastGood === undefined ? undefined : asPrice(lastGood),
      };
    }),
  );

  let pool: PoolStatusInput | null = null;
  if (poolId && poolConfig) {
    const reserves: PoolReserveInput[] = await Promise.all(
      poolList.map(async (token) => {
        const r = (await soroban.view(poolId, 'get_reserve', new Address(token).toScVal())) as { config: Raw; data: Raw };
        const d = r.data;
        return {
          asset: token,
          label: labels.get(token) ?? token,
          decimals: Number(r.config['decimals']),
          cFactor: Number(r.config['c_factor']),
          lFactor: Number(r.config['l_factor']),
          supplyCap: BigInt(r.config['supply_cap'] as bigint),
          enabled: r.config['enabled'] === true,
          // Reserve::total_supply / total_liabilities (pool/src/pool/reserve.rs @ 0bf9b74).
          totalSupply: (BigInt(d['b_supply'] as bigint) * BigInt(d['b_rate'] as bigint)) / SCALAR_12,
          totalLiabilities: (BigInt(d['d_supply'] as bigint) * BigInt(d['d_rate'] as bigint) + SCALAR_12 - 1n) / SCALAR_12,
        };
      }),
    );
    let backstop: PoolStatusInput['backstop'] = null;
    if (backstopId) {
      const data = (await soroban.view(backstopId, 'pool_data', new Address(poolId).toScVal())) as { blnd: bigint; usdc: bigint };
      backstop = { blnd: BigInt(data.blnd), usdc: BigInt(data.usdc), thresholdMet: backstopThresholdMet(BigInt(data.blnd), BigInt(data.usdc)) };
    }
    pool = {
      id: poolId,
      status: Number(poolConfig['status']),
      oracle: String(poolConfig['oracle']),
      reserves,
      instanceLiveUntil: await liveUntil(soroban, new Contract(poolId).getFootprint()),
      backstop,
    };
  }

  return {
    network: 'testnet',
    ledger,
    adapter: {
      id: adapterId,
      decimals: Number(decimals),
      sourceDecimals,
      admin: String(admin),
      pendingAdmin: pendingAdmin ? String(pendingAdmin) : null,
      guardian: String(guardian),
      queuedGuardian: asQueuedAddress(queuedGuardian),
      refUpdater: refUpdater === undefined ? undefined : refUpdater === null ? null : String(refUpdater),
      queuedRefUpdater: queuedRefUpdater === undefined ? undefined : asQueuedAddress(queuedRefUpdater),
      source: sourceId,
      queuedSource: asQueuedAddress(queuedSource),
      sourceResolutionSecs,
      navOracle: navOracle === undefined ? undefined : navOracle === null ? null : String(navOracle),
      queuedNavOracle:
        queuedNavOracle === undefined
          ? undefined
          : queuedNavOracle && typeof queuedNavOracle === 'object'
            ? { address: (queuedNavOracle as Raw)['address'] == null ? null : String((queuedNavOracle as Raw)['address']), eta: Number((queuedNavOracle as Raw)['eta']) }
            : null,
      instanceLiveUntil: instanceEntry.liveUntilLedgerSeq ?? null,
      codeLiveUntil,
      assets,
    },
    pool,
    guard: opts.guardId ? { id: opts.guardId, pendingAdmin: await soroban.view(opts.guardId, 'pending_admin').then((a) => (a ? String(a) : null), () => null), instanceLiveUntil: await liveUntil(soroban, new Contract(opts.guardId).getFootprint()), queuedPoolAdmin: asQueuedAddress(await soroban.view(opts.guardId, 'queued_pool_admin').catch(() => null)), limits: await readGuardLimits(soroban, opts.guardId, pool?.reserves.map((r) => r.asset) ?? []) } : null,
  };
}

/** A pool guard `ReserveLimit` as returned by a view (D18). */
function asGuardLimit(v: unknown): GuardLimit | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Raw;
  return { maxCFactor: Number(o['max_c_factor']), maxLFactor: Number(o['max_l_factor']), maxSupplyCap: BigInt(o['max_supply_cap'] as bigint) };
}

/**
 * D18: each reserve's limit and queued limit on the pool guard. `undefined`
 * when the guard has no `reserve_limit` (a guard from before D18).
 */
async function readGuardLimits(soroban: Soroban, guardId: string, assets: string[]): Promise<NonNullable<StatusSnapshot['guard']>['limits']> {
  const out: NonNullable<NonNullable<StatusSnapshot['guard']>['limits']> = {};
  for (const asset of assets) {
    let limit: unknown;
    try {
      limit = await soroban.view(guardId, 'reserve_limit', new Address(asset).toScVal());
    } catch (e) {
      if (e instanceof Error && /non-?existent|MissingValue/i.test(e.message)) return undefined;
      throw e;
    }
    const q = (await soroban.view(guardId, 'queued_reserve_limit', new Address(asset).toScVal())) as Raw | null;
    const ql = q ? asGuardLimit(q['limit']) : null;
    out[asset] = { limit: asGuardLimit(limit), queued: q && ql ? { limit: ql, eta: Number(q['eta']) } : null };
  }
  return out;
}

/** Snapshot options from the environment: AEGIS_MONITOR_MARKETS on HORIZON_URL. */
export function snapshotOptionsFromEnv(env: Record<string, string | undefined>, guardId: string | null): SnapshotOptions {
  const markets = parseMarkets(env['AEGIS_MONITOR_MARKETS']);
  const pegMarkets = parseMarkets(env['AEGIS_MONITOR_PEG_MARKETS']);
  const horizonUrl = env['HORIZON_URL'];
  return {
    guardId,
    markets,
    pegMarkets,
    horizon: (markets.size > 0 || pegMarkets.size > 0) && horizonUrl ? new HorizonClient(horizonUrl) : undefined,
    navFeed: parseNavFeed(env['AEGIS_NAV_ORACLE'], env['AEGIS_NAV_ASSETS']),
  };
}

/** The pool guard recorded by setup-pool for this pool, if any. */
export function stateGuard(poolId: string | null): string | null {
  if (!poolId || !existsSync(STATE_FILE)) return null;
  try {
    const state = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as Record<string, unknown>;
    return state['pool'] === poolId && typeof state['poolGuard'] === 'string' ? state['poolGuard'] : null;
  } catch {
    return null;
  }
}

export function stateBackstop(poolId: string | null): string | null {
  if (!poolId || !existsSync(STATE_FILE)) return null;
  try {
    const state = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as Record<string, unknown>;
    return state['pool'] === poolId && typeof state['backstop'] === 'string' ? state['backstop'] : null;
  } catch {
    return null;
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      adapter: { type: 'string' },
      pool: { type: 'string' },
      backstop: { type: 'string' },
      guard: { type: 'string' },
      out: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const env = process.env;
  const adapterId = values.adapter ?? env['AEGIS_ADAPTER_ID'];
  const poolArg = values.pool ?? env['AEGIS_POOL_ID'] ?? 'none';
  const poolId = poolArg === 'none' ? null : poolArg;
  const backstopId = values.backstop ?? stateBackstop(poolId);
  for (const [name, id] of [['adapter', adapterId], ['pool', poolId], ['backstop', backstopId]] as const) {
    if (id !== null && id !== undefined && !StrKey.isValidContract(id)) {
      process.stderr.write(`--${name} must be a contract address (C...)\n${USAGE}\n`);
      return 2;
    }
  }
  if (!adapterId) {
    process.stderr.write(`No adapter: pass --adapter or set AEGIS_ADAPTER_ID\n${USAGE}\n`);
    return 2;
  }
  const soroban = new Soroban(testnetSettings(env));
  const guardId = values.guard ?? env['AEGIS_POOL_GUARD_ID'] ?? stateGuard(poolId);
  const snapshot = await readSnapshot(soroban, adapterId, poolId, backstopId, snapshotOptionsFromEnv(env, guardId));
  const report = evaluateStatus(snapshot, DEFAULT_STATUS_THRESHOLDS);
  const json = `${JSON.stringify(report, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`;
  if (values.out) writeFileSync(values.out, json);
  process.stdout.write(values.json ? json : statusSummary(report));
  return report.verdict === 'alert' ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`status: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(2);
    },
  );
}
