import { describe, expect, it } from 'vitest';
import { suggestAssetClass } from '../src/asset-class.ts';
import type { Sep1Currency, Sep1Section } from '../src/sep1.ts';

const sep1 = (c: Partial<Sep1Currency> | null, status: Sep1Section['status'] = 'ok'): Sep1Section =>
  ({
    status,
    homeDomain: 'issuer.example',
    url: 'https://issuer.example/.well-known/stellar.toml',
    orgName: 'Issuer',
    error: null,
    currency: c && { code: 'TKN', issuer: 'G', name: null, status: null, isAssetAnchored: true, anchorAssetType: null, anchorAsset: null, attestationOfReserve: null, redemptionInstructions: null, regulated: null, approvalServer: null, ...c },
  }) as Sep1Section;

describe('suggestAssetClass (stellar.toml → default asset class)', () => {
  it('reads USTRY as a tokenized treasury and says why', () => {
    expect(suggestAssetClass(sep1({ anchorAssetType: 'bond', anchorAsset: 'US Treasury Notes', name: 'Etherfuse USTRY' }))).toEqual({
      value: 'tokenized_treasury',
      basis: 'stellar.toml: anchor_asset_type bond anchor_asset "US Treasury Notes"',
    });
  });

  it('maps the SEP-1 anchor types and money market funds', () => {
    expect(suggestAssetClass(sep1({ anchorAssetType: 'bond', anchorAsset: 'ACME 2030 notes' }))?.value).toBe('corporate_bond');
    expect(suggestAssetClass(sep1({ anchorAssetType: 'other', name: 'Government Money Market Fund' }))?.value).toBe('money_market_fund');
    expect(suggestAssetClass(sep1({ anchorAssetType: 'stock' }))?.value).toBe('equity');
    expect(suggestAssetClass(sep1({ anchorAssetType: 'realestate' }))?.value).toBe('real_estate');
    expect(suggestAssetClass(sep1({ anchorAssetType: 'commodity' }))?.value).toBe('commodity');
    expect(suggestAssetClass(sep1({ anchorAssetType: 'fiat' }))?.value).toBe('stablecoin');
  });

  it('suggests nothing without a listed entry or a known type', () => {
    expect(suggestAssetClass(null)).toBeNull();
    expect(suggestAssetClass(sep1(null))).toBeNull();
    expect(suggestAssetClass(sep1({ anchorAssetType: 'bond', anchorAsset: 'US Treasury Notes' }, 'not_listed'))).toBeNull();
    expect(suggestAssetClass(sep1({ anchorAssetType: 'crypto' }))).toBeNull();
  });
});
