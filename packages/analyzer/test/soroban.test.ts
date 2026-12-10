import { Address, StrKey, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { aquariusPoolAddresses, formatSep40Asset, parseInstanceJson, sortContractIds } from '../src/soroban.ts';
import { USTRY, USTRY_ISSUER, USTRY_SAC_ADMIN, USTRY_SAC_INSTANCE_JSON, WASM_HASH, testAccount } from './fixtures.ts';

function instance(executable: unknown, storage: unknown[] = []): unknown {
  return { contract_data: { val: { contract_instance: { executable, storage } } } };
}

describe('parseInstanceJson', () => {
  it('reads asset, admin and metadata from the mainnet USTRY SAC entry', () => {
    expect(parseInstanceJson(USTRY_SAC_INSTANCE_JSON)).toEqual({
      executable: 'stellar_asset',
      asset: { kind: 'credit', code: 'USTRY', issuer: USTRY_ISSUER },
      admin: USTRY_SAC_ADMIN,
      metadata: { decimals: 7, name: USTRY, symbol: 'USTRY' },
    });
  });

  it('falls back to the METADATA name when AssetInfo is missing, and admin is null when unset', () => {
    const storage = USTRY_SAC_INSTANCE_JSON.contract_data.val.contract_instance.storage.slice(0, 1);
    const parsed = parseInstanceJson(instance('stellar_asset', storage));
    expect(parsed).toMatchObject({ asset: { kind: 'credit', code: 'USTRY', issuer: USTRY_ISSUER }, admin: null });
  });

  it('reads an AlphaNum4 asset with a real NUL padding and a native SAC', () => {
    const issuer = testAccount(7);
    // The SAC stores the issuer as its raw 32-byte ed25519 key.
    const issuerHex = Buffer.from(StrKey.decodeEd25519PublicKey(issuer)).toString('hex');
    const alpha4 = parseInstanceJson(
      instance('stellar_asset', [
        {
          key: { vec: [{ symbol: 'AssetInfo' }] },
          val: {
            vec: [
              { symbol: 'AlphaNum4' },
              {
                map: [
                  { key: { symbol: 'asset_code' }, val: { string: 'AB\u0000\u0000' } },
                  { key: { symbol: 'issuer' }, val: { bytes: issuerHex } },
                ],
              },
            ],
          },
        },
      ]),
    );
    expect(alpha4).toMatchObject({ asset: { kind: 'credit', code: 'AB', issuer } });

    const native = parseInstanceJson(
      instance('stellar_asset', [{ key: { vec: [{ symbol: 'AssetInfo' }] }, val: { vec: [{ symbol: 'Native' }] } }]),
    );
    expect(native).toMatchObject({ asset: { kind: 'native' } });
  });

  it('reads a custom wasm contract with SEP-41 style metadata', () => {
    const parsed = parseInstanceJson(
      instance({ wasm: WASM_HASH }, [
        {
          key: { symbol: 'METADATA' },
          val: { map: [{ key: { symbol: 'decimal' }, val: { u32: 6 } }] },
        },
      ]),
    );
    expect(parsed).toEqual({
      executable: 'wasm',
      wasmHash: WASM_HASH,
      metadata: { decimals: 6, name: null, symbol: null },
    });
  });

  it('rejects entries that are not contract instances', () => {
    expect(() => parseInstanceJson({ account: {} })).toThrow(/not a contract instance/);
    expect(() => parseInstanceJson(instance({ something: 'else' }))).toThrow(/Unknown contract executable/);
  });
});

describe('formatSep40Asset', () => {
  it('renders decoded SEP-40 assets', () => {
    expect(formatSep40Asset(['Stellar', 'CABC'])).toBe('Stellar:CABC');
    expect(formatSep40Asset(['Other', 'USD'])).toBe('Other:USD');
  });
});

describe('Aquarius helpers', () => {
  const POOL = 'CCX2TYR4AQTPPMTZOIMP3YIBHAYLLSTXVP47PAGTL753PCQFSKV32MIA';
  const USTRY_SAC = 'CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR';
  const USDC_SAC = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75';

  it('reads pool addresses from the get_pools map', () => {
    const map = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvBytes(Buffer.alloc(32, 7)), val: new Address(POOL).toScVal() }),
    ]);
    expect(aquariusPoolAddresses(map)).toEqual([POOL]);
    expect(aquariusPoolAddresses(xdr.ScVal.scvMap([]))).toEqual([]);
    expect(aquariusPoolAddresses(null)).toEqual([]);
    expect(() => aquariusPoolAddresses(xdr.ScVal.scvVoid())).toThrow(/not a map/);
  });

  it('sorts tokens by contract id bytes (the mainnet USTRY/USDC order)', () => {
    expect(sortContractIds([USDC_SAC, USTRY_SAC])).toEqual([USTRY_SAC, USDC_SAC]);
    expect(sortContractIds([USTRY_SAC, USDC_SAC])).toEqual([USTRY_SAC, USDC_SAC]);
  });
});
