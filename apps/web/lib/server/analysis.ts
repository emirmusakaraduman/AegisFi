/**
 * Screens 1–3 on the server: analyzer card, risk-engine recommendation,
 * simulator run. Inputs from the browser are untrusted and re-validated here.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ASSET_CLASSES, HorizonClient, applyPlannedSetup, InputError, RpcSorobanReader, analyzeToken, networkConfig, parseInput, systemResolveHost, type AssetClass, type FetchLike, type RiskCard } from '@aegisfi/analyzer';
import { loadRiskConfig, parseRiskCard, recommend, type RiskReport } from '@aegisfi/risk-engine';
import { DEFAULT_SIM_CONFIG_PATH, buildContext, parseSimConfig, runAll, type SimConfig, type SimulationReport } from '@aegisfi/simulator';
import { EXAMPLE_ASSUMPTIONS } from '../workbench-state.ts';
import { env, repoRoot } from './env.ts';
import { BadRequest } from './errors.ts';
import { asRecord, parseWith } from './schemas.ts';
import { z } from 'zod';

export { BadRequest };

export interface AnalyzeRequest {
  network: 'mainnet' | 'testnet';
  asset: string;
  assetClass?: AssetClass | undefined;
  usesAegisAdapter: boolean;
  /** null = not declared: an AUTH_REQUIRED token then stays NEEDS_INPUT. */
  liquidatorAuthorizationPlanned: boolean | null;
}

/** true / false as sent; anything else (missing, null) = not declared. Never defaults to "planned". */
export function declared(v: unknown): boolean | null {
  return v === true ? true : v === false ? false : null;
}

const analyzeShape = z.object({
  network: z.enum(['mainnet', 'testnet'], { error: 'network must be mainnet or testnet' }),
  asset: z.string({ error: 'asset must be CODE:ISSUER or a contract address' }).trim().min(1, 'asset must be CODE:ISSUER or a contract address').max(120, 'asset must be CODE:ISSUER or a contract address'),
});

export function parseAnalyzeRequest(raw: unknown): AnalyzeRequest {
  const r = asRecord(raw);
  const { network, asset } = parseWith(analyzeShape, r);
  const cls = r['assetClass'];
  if (cls !== undefined && cls !== null && cls !== '' && !(ASSET_CLASSES as readonly unknown[]).includes(cls)) throw new BadRequest('unknown asset class');
  return {
    network,
    asset,
    assetClass: cls ? (cls as AssetClass) : undefined,
    usesAegisAdapter: r['usesAegisAdapter'] !== false,
    liquidatorAuthorizationPlanned: declared(r['liquidatorAuthorizationPlanned']),
  };
}

/** Read-only analysis against Horizon and Soroban RPC (mainnet reads are allowed; nothing is signed). */
export async function analyze(req: AnalyzeRequest): Promise<RiskCard> {
  let input;
  try {
    input = parseInput(req.asset);
  } catch (e) {
    throw new BadRequest(e instanceof InputError ? e.message : 'asset must be CODE:ISSUER or a contract address');
  }
  const net = networkConfig(req.network, env());
  return analyzeToken(
    input,
    {
      network: net,
      rawInput: req.asset,
      assetClass: req.assetClass,
      plannedSetup: { usesAegisAdapter: req.usesAegisAdapter, liquidatorAuthorizationPlanned: req.liquidatorAuthorizationPlanned },
    },
    { horizon: new HorizonClient(net.horizonUrl), soroban: new RpcSorobanReader(net.rpcUrl, net.passphrase), fetch: globalThis.fetch as unknown as FetchLike, resolveHost: systemResolveHost },
  );
}

/**
 * The saved card with the setup inputs the demo declares (the pool uses the adapter, liquidators
 * will be authorized, the issuer's NAV), so its verdict is decided from them like the risk engine's.
 */
export function demoCard(): RiskCard {
  return applyPlannedSetup(exampleCard(), { usesAegisAdapter: true, liquidatorAuthorizationPlanned: true, referenceNavUsd: EXAMPLE_ASSUMPTIONS.referenceNavUsd });
}

/**
 * The same card with the answers the user gave since the analysis (adapter, liquidator authorization, NAV):
 * red lines and verdict are decided again from the facts in the card. Nothing is fetched.
 */
export function recheckFor(raw: unknown): RiskCard {
  const r = asRecord(raw);
  let card: RiskCard;
  try {
    card = parseRiskCard(r['card']);
  } catch {
    throw new BadRequest('card is not a valid risk card');
  }
  const nav = r['referenceNavUsd'];
  if (nav !== null && nav !== undefined && !(typeof nav === 'number' && Number.isFinite(nav) && nav > 0 && nav < 1e9)) throw new BadRequest('referenceNavUsd must be a positive number');
  return applyPlannedSetup(card, {
    usesAegisAdapter: declared(r['usesAegisAdapter']),
    liquidatorAuthorizationPlanned: declared(r['liquidatorAuthorizationPlanned']),
    referenceNavUsd: typeof nav === 'number' ? nav : null,
  });
}

/** The committed USTRY mainnet card (Phase 1), for an offline demo. */
export function exampleCard(): RiskCard {
  return parseRiskCard(JSON.parse(readFileSync(join(repoRoot(), 'packages', 'analyzer', 'examples', 'ustry-mainnet.json'), 'utf8')));
}

export interface RecommendRequest {
  card: unknown;
  liquidationDays: number;
  targetPoolSizeUsd: number;
  usesAegisAdapter: boolean;
  liquidatorAuthorizationPlanned: boolean | null;
  /** Issuer NAV in USD; becomes the adapter's ref_price. */
  referenceNavUsd?: number | null;
  /** USD value of the pool's backstop (covers a freeze or clawback). */
  backstopUsd?: number | null;
}

function positive(r: Record<string, unknown>, key: string, min: number, max: number): number {
  const v = Number(r[key]);
  if (!Number.isFinite(v) || v < min || v > max) throw new BadRequest(`${key} must be between ${min} and ${max}`);
  return v;
}

/** An optional number in [min, max]; empty / missing = undefined. */
function optional(r: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const raw = r[key];
  if (raw === undefined || raw === null || raw === '') return undefined;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < min || v > max) throw new BadRequest(`${key} must be between ${min} and ${max}`);
  return v;
}

export function recommendFor(raw: unknown): RiskReport {
  const r = asRecord(raw);
  let card: RiskCard;
  try {
    card = parseRiskCard(r['card']);
  } catch (e) {
    throw new BadRequest(`invalid risk card: ${e instanceof Error ? e.message : String(e)}`);
  }
  // The issuer's NAV (ref_price) and the pool's backstop: the engine asks for
  // them (NEEDS_INPUT) when the asset class needs a NAV or the issuer can
  // freeze or claw back.
  const nav = optional(r, 'referenceNavUsd', 1e-9, 1e9);
  const backstop = optional(r, 'backstopUsd', 0, 1e12);
  return recommend(
    card,
    {
      liquidationDays: positive(r, 'liquidationDays', 0.05, 30),
      targetPoolSizeUsd: positive(r, 'targetPoolSizeUsd', 1_000, 1e10),
      plannedSetup: {
        usesAegisAdapter: r['usesAegisAdapter'] !== false,
        liquidatorAuthorizationPlanned: declared(r['liquidatorAuthorizationPlanned']),
        ...(nav !== undefined ? { referenceNavUsd: nav } : {}),
      },
      ...(backstop !== undefined ? { backstopUsd: backstop } : {}),
    },
    { config: loadRiskConfig(), configSource: 'packages/risk-engine/config/risk-config.json' },
  );
}

/**
 * The shipped simulator config, with the synthetic portfolio sized to fit the
 * pool being tested: at most 80% of the supply cap and 80% of the lendable
 * USDC, so a smaller user-chosen pool still gets 50 positions.
 */
export function fitSimConfig(base: SimConfig, report: RiskReport): { config: SimConfig; note: string | null } {
  const rec = report.recommendations!;
  const decimals = rec.rwaReserve.config.decimals;
  const capTokens = Number(BigInt(rec.rwaReserve.config.supply_cap)) / 10 ** decimals;
  const ref = Number(BigInt(rec.adapter.rwa.config.ref_price)) / 10 ** report.analysis!.prices.oracleDecimals;
  const c = rec.rwaReserve.config.c_factor / 1e7;
  const lendable = report.assumptions.targetPoolSizeUsd * (rec.debtReserve.max_util.onChain as number) / 1e7;
  const p = base.portfolio;
  const meanInvHf = Array.from({ length: p.positions }, (_, i) => 1 / (p.minHealthFactor + ((p.maxHealthFactor - p.minHealthFactor) * i) / (p.positions - 1))).reduce((a, b) => a + b, 0) / p.positions;
  const byCap = (0.8 * capTokens) / p.positions;
  const byDebt = (0.8 * lendable) / (p.positions * ref * c * meanInvHf);
  const q = Math.min(p.collateralTokensPerPosition, byCap, byDebt);
  if (!(q > 0)) throw new BadRequest('the pool is too small to hold the synthetic portfolio');
  if (q === p.collateralTokensPerPosition) return { config: base, note: null };
  const rounded = Math.max(1, Math.floor(q));
  return {
    config: { ...base, portfolio: { ...p, collateralTokensPerPosition: rounded } },
    note: `Synthetic positions resized to ${rounded.toLocaleString('en-US')} tokens each (from ${p.collateralTokensPerPosition.toLocaleString('en-US')}) to fit this pool's supply cap and lendable USDC.`,
  };
}

export function simulateFor(card: RiskCard, report: RiskReport): SimulationReport & { portfolioNote: string | null } {
  if (!report.recommendations || !report.analysis) throw new BadRequest('no recommendations to stress-test');
  const configBytes = readFileSync(DEFAULT_SIM_CONFIG_PATH);
  const base = parseSimConfig(JSON.parse(configBytes.toString('utf8')));
  const riskConfig = loadRiskConfig();
  const { config, note } = fitSimConfig(base, report);
  let built;
  try {
    built = buildContext(config, card, report, riskConfig);
  } catch (e) {
    throw new BadRequest(e instanceof Error ? e.message : String(e));
  }
  const out = runAll({ config, configPath: DEFAULT_SIM_CONFIG_PATH, riskConfig, configSha256: createHash('sha256').update(configBytes).digest('hex'), cardPath: '', reportPath: '', report: built.report, context: built.context });
  return { ...out, inputs: { ...out.inputs, config: 'packages/simulator/config/sim-config.json', card: `${card.token.code ?? card.token.symbol ?? 'token'} risk card (${card.network})`, riskReport: 'parameters from screen 2' }, portfolioNote: note };
}
