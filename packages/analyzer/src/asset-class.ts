/**
 * A default asset class from what the issuer publishes in its stellar.toml
 * (SEP-1 `anchor_asset_type`, `anchor_asset`, `name`). Only a suggestion: the
 * card marks it `source: 'stellar_toml'` and the user confirms or changes it.
 * The class decides how the price band is built (NAV-priced or market-priced).
 */
import type { AssetClass } from './config.ts';
import type { Sep1Section } from './sep1.ts';

export interface AssetClassSuggestion {
  value: AssetClass;
  /** What it was read from, for the UI. */
  basis: string;
}

export function suggestAssetClass(sep1: Sep1Section | null): AssetClassSuggestion | null {
  const c = sep1?.status === 'ok' ? sep1.currency : null;
  if (!c) return null;
  const type = (c.anchorAssetType ?? '').trim().toLowerCase();
  const text = `${c.anchorAsset ?? ''} ${c.name ?? ''}`.toLowerCase();
  const basis = ['anchor_asset_type', c.anchorAssetType, c.anchorAsset ? `anchor_asset "${c.anchorAsset}"` : null].filter(Boolean).join(' ');
  const pick = (value: AssetClass): AssetClassSuggestion => ({ value, basis: `stellar.toml: ${basis || `name "${c.name}"`}` });

  if (/money[ -]?market|\bmmf\b/.test(text)) return pick('money_market_fund');
  if (/treasur|t-?bill|t-?note|government bond|\bgilt|\bcetes\b|sovereign/.test(text)) return pick('tokenized_treasury');
  switch (type) {
    case 'bond':
      return pick('corporate_bond');
    case 'stock':
      return pick('equity');
    case 'commodity':
      return pick('commodity');
    case 'realestate':
      return pick('real_estate');
    case 'fiat':
      return pick('stablecoin');
    default:
      return null;
  }
}
