#!/usr/bin/env node
/**
 * AegisFi analyzer CLI: prints a risk card JSON for one token.
 *
 *   node src/cli.ts --network mainnet --asset USTRY:GCRY... --asset-class tokenized_treasury
 *   node src/cli.ts --network testnet --contract C... --oracle C...
 *
 * JSON goes to stdout (or --out); a short human summary goes to stderr.
 */
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { analyzeToken } from './analyze.ts';
import { InputError, parseClassicAsset, parseInput } from './asset.ts';
import { systemResolveHost } from './sep1.ts';
import { ASSET_CLASSES, isAssetClass, networkConfig, type NetworkName } from './config.ts';
import { HorizonClient, type FetchLike } from './horizon.ts';
import { isOracleKind, type RiskCard } from './risk-card.ts';
import { RpcSorobanReader } from './soroban.ts';

const USAGE = `Usage: analyze (--asset CODE:ISSUER | --contract C...) [options]

  --network mainnet|testnet        default: testnet (read-only on both)
  --asset CODE:ISSUER              classic asset
  --contract C...                  SAC or custom Soroban token contract
  --asset-class <class>            ${ASSET_CLASSES.join(', ')}
  --reference-nav <usd>            reference NAV / price for the adapter
  --uses-adapter true|false        will the pool price through the AegisFi adapter?
  --liquidator-auth-planned true|false
  --contract-reviewed true|false   custom contracts only
  --oracle C...                    SEP-40 oracle to probe (mainnet default: Reflector DEX)
  --oracle-kind dex|aggregated|admin  what the oracle's price is made from, if not known
  --no-oracle                      skip the oracle check
  --no-rpc                         skip all Soroban RPC calls (SAC admin, oracle, Soroswap, Aquarius)
  --no-sep1                        do not fetch the issuer's stellar.toml
  --quote ASSET                    quote asset (repeatable), e.g. native or USDC:G...
  --out <file>                     write JSON to a file instead of stdout
`;

function parseBool(name: string, value: string | undefined): boolean | null {
  if (value === undefined) return null;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new InputError(`--${name} must be true or false`);
}

const MAX_INPUT = 1e15;

function parseNumber(name: string, value: string | undefined): number | null {
  if (value === undefined) return null;
  // Plain decimals only: Number() would also take 0x10, 1e3 and ' 5 '.
  const n = /^\d+(\.\d+)?$/.test(value) ? Number(value) : NaN;
  if (!Number.isFinite(n) || n <= 0 || n > MAX_INPUT) throw new InputError(`--${name} must be a positive number in plain digits (at most ${MAX_INPUT.toExponential(0)})`);
  return n;
}

function summary(card: RiskCard): string {
  const s = card.markets.summary;
  const usd = (n: number | null) => (n === null ? 'n/a' : `$${n.toLocaleString('en-US', { maximumFractionDigits: 4 })}`);
  const lines = [
    `Token     ${card.token.asset ?? card.token.contractId} [${card.token.type}] on ${card.network}`,
    card.issuer
      ? `Issuer    required=${card.issuer.flags.authRequired} revocable=${card.issuer.flags.authRevocable} clawback=${card.issuer.flags.authClawbackEnabled} immutable=${card.issuer.flags.authImmutable}`
      : 'Issuer    n/a (custom contract)',
    `SAC admin ${card.token.sac?.admin ?? 'n/a'}`,
    card.issuer
      ? `Keys      low ${card.issuer.control.keysForLow ?? 'none'} / medium ${card.issuer.control.keysForMedium ?? 'none'} / high ${card.issuer.control.keysForHigh ?? 'none'} key(s)`
      : 'Keys      n/a',
    `SEP-1     ${card.sep1 ? `${card.sep1.status}${card.sep1.orgName ? ` (${card.sep1.orgName})` : ''}${card.sep1.currency?.attestationOfReserve ? ', reserves attested' : ''}` : 'n/a'}`,
    card.supply
      ? `Supply    ${Math.round(card.supply.totalOutstanding).toLocaleString('en-US')} outstanding, ${((card.supply.contractShare ?? 0) * 100).toFixed(1)}% in contracts${card.supply.concentration ? `, top holder ${(card.supply.concentration.top1Share * 100).toFixed(1)}%` : ''}`
      : 'Supply    n/a',
    `Price     mid ${usd(s.midPriceUsd)} (${s.midPriceSource ?? 'none'}), oracle ${usd(card.priceSource.priceUsd)}`,
    `Depth     bids within 5%: ${usd(s.bidDepthUsd.find((b) => b.bandPct === 5)?.totalUsd ?? null)}, 7d volume ${usd(s.volume7dUsd)} (${s.tradeCount7d} trades), AMM TVL ${usd(s.ammTvlUsd)}`,
    `Liquidation ${card.liquidation.level}: ${card.liquidation.findings.map((f) => f.code).join(', ') || '-'}`,
    `Red lines ${card.redLines.map((r) => `${r.id}=${r.status}`).join(', ')}`,
    `Verdict   ${card.verdict.status}: ${card.verdict.summary}`,
  ];
  return lines.join('\n');
}

const OPTIONS = {
  network: { type: 'string', default: 'testnet' },
  asset: { type: 'string' },
  contract: { type: 'string' },
  'asset-class': { type: 'string' },
  'reference-nav': { type: 'string' },
  'uses-adapter': { type: 'string' },
  'liquidator-auth-planned': { type: 'string' },
  'contract-reviewed': { type: 'string' },
  oracle: { type: 'string' },
  'oracle-kind': { type: 'string' },
  'no-oracle': { type: 'boolean', default: false },
  'no-rpc': { type: 'boolean', default: false },
  'no-sep1': { type: 'boolean', default: false },
  quote: { type: 'string', multiple: true },
  out: { type: 'string' },
  help: { type: 'boolean', short: 'h', default: false },
} as const;

function parseCliArgs() {
  try {
    return parseArgs({ options: OPTIONS, strict: true });
  } catch (e) {
    // Unknown options and missing values are input errors (exit code 2), not crashes.
    throw new InputError(e instanceof Error ? e.message : String(e));
  }
}

async function main(): Promise<void> {
  const { values } = parseCliArgs();

  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  const network = values.network as NetworkName;
  if (network !== 'mainnet' && network !== 'testnet') throw new InputError('--network must be mainnet or testnet');
  if (Boolean(values.asset) === Boolean(values.contract)) throw new InputError('Pass exactly one of --asset or --contract');
  const rawInput = (values.asset ?? values.contract) as string;
  const input = parseInput(rawInput);

  const assetClass = values['asset-class'];
  if (assetClass !== undefined && !isAssetClass(assetClass)) {
    throw new InputError(`--asset-class must be one of: ${ASSET_CLASSES.join(', ')}`);
  }

  const oracleKind = values['oracle-kind'];
  if (oracleKind !== undefined && !(isOracleKind(oracleKind) && oracleKind !== 'unknown')) {
    throw new InputError('--oracle-kind must be dex, aggregated or admin');
  }

  const net = networkConfig(network);
  const horizon = new HorizonClient(net.horizonUrl);
  const soroban = values['no-rpc'] ? null : new RpcSorobanReader(net.rpcUrl, net.passphrase);

  const card = await analyzeToken(
    input,
    {
      network: net,
      rawInput,
      assetClass,
      plannedSetup: {
        usesAegisAdapter: parseBool('uses-adapter', values['uses-adapter']),
        liquidatorAuthorizationPlanned: parseBool('liquidator-auth-planned', values['liquidator-auth-planned']),
        customContractReviewed: parseBool('contract-reviewed', values['contract-reviewed']),
        referenceNavUsd: parseNumber('reference-nav', values['reference-nav']),
      },
      oracle: values['no-oracle'] ? null : values.oracle,
      oracleKind,
      quoteAssets: values.quote?.map(parseClassicAsset),
    },
    { horizon, soroban, fetch: values['no-sep1'] ? null : (globalThis.fetch as unknown as FetchLike), resolveHost: systemResolveHost },
  );

  const json = `${JSON.stringify(card, null, 2)}\n`;
  if (values.out) {
    writeFileSync(values.out, json);
    process.stderr.write(`Risk card written to ${values.out}\n`);
  } else {
    process.stdout.write(json);
  }
  process.stderr.write(`${summary(card)}\n`);
}

main().catch((e: unknown) => {
  if (e instanceof InputError) {
    process.stderr.write(`${e.message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
  process.exitCode = 1;
});
