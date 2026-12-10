import { Asset, StrKey } from '@stellar/stellar-sdk';

/** A classic Stellar asset: native XLM or a credit asset (code + issuer). */
export type ClassicAsset = NativeAsset | CreditAsset;

export interface NativeAsset {
  kind: 'native';
}

export interface CreditAsset {
  kind: 'credit';
  code: string;
  issuer: string;
}

/** What the analyzer is asked to look at. */
export type AnalyzerInput =
  | { kind: 'classic'; asset: CreditAsset }
  | { kind: 'contract'; contractId: string };

const ASSET_CODE = /^[A-Za-z0-9]{1,12}$/;

export class InputError extends Error {
  override name = 'InputError';
}

/** Parse `native`, `XLM` or `CODE:ISSUER`. */
export function parseClassicAsset(raw: string): ClassicAsset {
  const value = raw.trim();
  if (value === 'native' || value === 'XLM') return { kind: 'native' };
  const parts = value.split(':');
  if (parts.length !== 2) {
    throw new InputError(`Expected CODE:ISSUER or "native", got "${raw}"`);
  }
  const [code, issuer] = parts as [string, string];
  if (!ASSET_CODE.test(code)) {
    throw new InputError(`Invalid asset code "${code}": 1-12 alphanumeric characters`);
  }
  if (!StrKey.isValidEd25519PublicKey(issuer)) {
    throw new InputError(`Invalid issuer account "${issuer}"`);
  }
  return { kind: 'credit', code, issuer };
}

/**
 * Parse the analyzer input: a contract address (`C...`) or a classic credit
 * asset (`CODE:ISSUER`). Native XLM is rejected: it has no issuer and is not an RWA.
 */
export function parseInput(raw: string): AnalyzerInput {
  const value = raw.trim();
  if (value.startsWith('C') && !value.includes(':')) {
    if (!StrKey.isValidContract(value)) {
      throw new InputError(`Invalid contract address "${raw}"`);
    }
    return { kind: 'contract', contractId: value };
  }
  const asset = parseClassicAsset(value);
  if (asset.kind === 'native') {
    throw new InputError('Native XLM has no issuer and is not an RWA; pass CODE:ISSUER or a contract address');
  }
  return { kind: 'classic', asset };
}

/** Canonical string form used across Horizon and the risk card: `native` or `CODE:ISSUER`. */
export function assetToString(asset: ClassicAsset): string {
  return asset.kind === 'native' ? 'native' : `${asset.code}:${asset.issuer}`;
}

export function sameAsset(a: ClassicAsset, b: ClassicAsset): boolean {
  return assetToString(a) === assetToString(b);
}

/** Horizon `*_asset_type` value. */
export function horizonAssetType(asset: ClassicAsset): 'native' | 'credit_alphanum4' | 'credit_alphanum12' {
  if (asset.kind === 'native') return 'native';
  return asset.code.length <= 4 ? 'credit_alphanum4' : 'credit_alphanum12';
}

/** Query parameters Horizon expects for an asset, e.g. `selling_asset_type`, `selling_asset_code`. */
export function horizonAssetParams(prefix: string, asset: ClassicAsset): Record<string, string> {
  const params: Record<string, string> = { [`${prefix}_asset_type`]: horizonAssetType(asset) };
  if (asset.kind === 'credit') {
    params[`${prefix}_asset_code`] = asset.code;
    params[`${prefix}_asset_issuer`] = asset.issuer;
  }
  return params;
}

/**
 * The Stellar Asset Contract (SAC) address of a classic asset on a network.
 * sha256(HashIdPreimage::ContractId{ networkId, FromAsset(asset) }), see docs/INTERFACES.md §11.2.
 */
export function deriveSacAddress(asset: ClassicAsset, networkPassphrase: string): string {
  const sdkAsset = asset.kind === 'native' ? Asset.native() : new Asset(asset.code, asset.issuer);
  return sdkAsset.contractId(networkPassphrase);
}
