/**
 * Structural check of a risk card read from JSON: the fields the engine uses,
 * with their types. The analyzer is the source of truth for the full schema.
 */
import { REFLECTOR_DEX_MAINNET, isOracleKind, type RiskCard } from '@aegisfi/analyzer';

export class CardError extends Error {
  override name = 'CardError';
}

/** Risk cards from schema 1.1.0 on carry the order book levels and volatility the engine needs. */
export const MIN_CARD_MINOR = 1;

type Check = (v: unknown, path: string) => void;

const isNum = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
const fail = (path: string, what: string): never => {
  throw new CardError(`risk card: ${path} must be ${what}`);
};

const number: Check = (v, p) => {
  if (!isNum(v)) fail(p, 'a number');
};
const numberOrNull: Check = (v, p) => {
  if (v !== null && !isNum(v)) fail(p, 'a number or null');
};
const string: Check = (v, p) => {
  if (typeof v !== 'string') fail(p, 'a string');
};
const stringOrNull: Check = (v, p) => {
  if (v !== null && typeof v !== 'string') fail(p, 'a string or null');
};
const boolean: Check = (v, p) => {
  if (typeof v !== 'boolean') fail(p, 'a boolean');
};
const booleanOrNull: Check = (v, p) => {
  if (v !== null && typeof v !== 'boolean') fail(p, 'a boolean or null');
};

function object(v: unknown, p: string, fields: Record<string, Check>): void {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) fail(p, 'an object');
  const o = v as Record<string, unknown>;
  for (const [k, check] of Object.entries(fields)) check(o[k], `${p}.${k}`);
}

const shape =
  (fields: Record<string, Check>): Check =>
  (v, p) =>
    object(v, p, fields);
const nullable =
  (check: Check): Check =>
  (v, p) => {
    if (v !== null) check(v, p);
  };
const array =
  (item: Check): Check =>
  (v, p) => {
    if (!Array.isArray(v)) fail(p, 'an array');
    (v as unknown[]).forEach((x, i) => {
      item(x, `${p}[${i}]`);
    });
  };

const level = shape({ price: number, amount: number });
const finding = shape({ code: string, severity: string, message: string });

const CARD: Record<string, Check> = {
  schemaVersion: string,
  generatedAt: string,
  network: string,
  input: string,
  token: shape({ type: string, asset: stringOrNull, contractId: stringOrNull, symbol: stringOrNull, decimals: numberOrNull, wasmHash: stringOrNull }),
  issuer: nullable(
    shape({
      flags: shape({ authRequired: boolean, authRevocable: boolean, authClawbackEnabled: boolean, authImmutable: boolean }),
      powers: shape({ requiresAuthorization: boolean, canFreeze: boolean, canClawback: boolean, flagsLocked: boolean }),
    }),
  ),
  assetClass: shape({ value: string }),
  plannedSetup: shape({
    usesAegisAdapter: booleanOrNull,
    liquidatorAuthorizationPlanned: booleanOrNull,
    customContractReviewed: booleanOrNull,
    referenceNavUsd: numberOrNull,
  }),
  markets: shape({
    pairs: array(
      shape({
        quote: string,
        quoteUsd: numberOrNull,
        orderBook: shape({ bidsTruncated: boolean, asksTruncated: boolean }),
        levels: shape({ bids: array(level), asks: array(level) }),
      }),
    ),
    amm: shape({
      pools: array(shape({ id: string, feeBp: number, counter: string, tokenReserve: number, counterReserve: number, counterUsd: numberOrNull })),
    }),
    summary: shape({
      midPriceUsd: numberOrNull,
      spreadPct: numberOrNull,
      volatility: nullable(shape({ quote: string, returns: number, dailyStdDevPct: number })),
    }),
  }),
  priceSource: shape({
    oracle: stringOrNull,
    kind: (v, p) => {
      // Cards from before 1.2.0 have no kind; parseRiskCard fills it in.
      if (v !== undefined && !(typeof v === 'string' && isOracleKind(v))) fail(p, 'dex, aggregated, admin or unknown');
    },
    checked: boolean,
    error: stringOrNull,
    priceUsd: numberOrNull,
    ageSecs: numberOrNull,
    quote: nullable(shape({ decimals: number, resolution: numberOrNull })),
  }),
  liquidation: shape({ level: string, findings: array(finding) }),
  warnings: array(finding),
};

/** Check `raw` and return it as a RiskCard. Throws CardError naming the first bad field. */
export function parseRiskCard(raw: unknown): RiskCard {
  object(raw, 'card', { schemaVersion: string });
  const version = (raw as { schemaVersion: string }).schemaVersion;
  const m = /^1\.(\d+)\.\d+$/.exec(version);
  if (!m || Number(m[1]) < MIN_CARD_MINOR) {
    throw new CardError(`risk card schema ${version} is not supported: need 1.${MIN_CARD_MINOR}.x or later 1.x (re-run the analyzer)`);
  }
  object(raw, 'card', CARD);
  const card = raw as RiskCard;
  const ps = card.priceSource as RiskCard['priceSource'] & { kind?: unknown };
  if (ps.kind === undefined) {
    // 1.1.0 cards: the only oracle with a known make is Reflector's DEX feed.
    const dex = ps.oracle === REFLECTOR_DEX_MAINNET;
    return { ...card, priceSource: { ...ps, kind: dex ? 'dex' : 'unknown', kindSource: dex ? 'known' : 'none' } };
  }
  return card;
}
