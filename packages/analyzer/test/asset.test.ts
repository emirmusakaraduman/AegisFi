import { Networks } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import {
  InputError,
  assetToString,
  deriveSacAddress,
  horizonAssetParams,
  parseClassicAsset,
  parseInput,
} from '../src/asset.ts';
import { networkConfig } from '../src/config.ts';
import { USDC_ISSUER, USDC_SAC, USTRY, USTRY_ISSUER, USTRY_SAC } from './fixtures.ts';

describe('parseClassicAsset', () => {
  it('parses native and CODE:ISSUER', () => {
    expect(parseClassicAsset('native')).toEqual({ kind: 'native' });
    expect(parseClassicAsset('XLM')).toEqual({ kind: 'native' });
    expect(parseClassicAsset(` ${USTRY} `)).toEqual({ kind: 'credit', code: 'USTRY', issuer: USTRY_ISSUER });
  });

  it('rejects malformed codes and issuers', () => {
    expect(() => parseClassicAsset('USTRY')).toThrow(InputError);
    expect(() => parseClassicAsset(`TOOLONGCODE13:${USTRY_ISSUER}`)).toThrow(/Invalid asset code/);
    expect(() => parseClassicAsset(`US-TRY:${USTRY_ISSUER}`)).toThrow(/Invalid asset code/);
    expect(() => parseClassicAsset('USTRY:GABC')).toThrow(/Invalid issuer/);
    expect(() => parseClassicAsset(`USTRY:${USTRY_SAC}`)).toThrow(/Invalid issuer/);
  });
});

describe('parseInput', () => {
  it('treats a C... address as a contract', () => {
    expect(parseInput(USTRY_SAC)).toEqual({ kind: 'contract', contractId: USTRY_SAC });
  });

  it('treats CODE:ISSUER as a classic asset, even when the code starts with C', () => {
    expect(parseInput(`CETES:${USTRY_ISSUER}`)).toEqual({
      kind: 'classic',
      asset: { kind: 'credit', code: 'CETES', issuer: USTRY_ISSUER },
    });
  });

  it('rejects native XLM and invalid contract addresses', () => {
    expect(() => parseInput('native')).toThrow(/not an RWA/);
    expect(() => parseInput(`${USTRY_SAC.slice(0, -1)}A`)).toThrow(/Invalid contract address/);
  });
});

describe('Horizon asset parameters', () => {
  it('uses credit_alphanum4 up to 4 characters and credit_alphanum12 above', () => {
    expect(horizonAssetParams('selling', { kind: 'credit', code: 'USDC', issuer: USDC_ISSUER })).toEqual({
      selling_asset_type: 'credit_alphanum4',
      selling_asset_code: 'USDC',
      selling_asset_issuer: USDC_ISSUER,
    });
    expect(horizonAssetParams('base', { kind: 'credit', code: 'USTRY', issuer: USTRY_ISSUER })['base_asset_type']).toBe(
      'credit_alphanum12',
    );
    expect(horizonAssetParams('buying', { kind: 'native' })).toEqual({ buying_asset_type: 'native' });
    expect(assetToString({ kind: 'native' })).toBe('native');
  });
});

describe('deriveSacAddress', () => {
  // Expected values are the SAC addresses Horizon reports as `contract_id` on mainnet.
  it('matches the deployed mainnet SACs of USTRY and USDC', () => {
    expect(deriveSacAddress({ kind: 'credit', code: 'USTRY', issuer: USTRY_ISSUER }, Networks.PUBLIC)).toBe(USTRY_SAC);
    expect(deriveSacAddress({ kind: 'credit', code: 'USDC', issuer: USDC_ISSUER }, Networks.PUBLIC)).toBe(USDC_SAC);
  });

  it('depends on the network', () => {
    const asset = { kind: 'credit', code: 'USTRY', issuer: USTRY_ISSUER } as const;
    expect(deriveSacAddress(asset, Networks.TESTNET)).not.toBe(USTRY_SAC);
  });
});

describe('networkConfig', () => {
  it('defaults mainnet to Horizon, a public RPC and the Reflector DEX oracle', () => {
    const net = networkConfig('mainnet', {});
    expect(net.horizonUrl).toBe('https://horizon.stellar.org');
    expect(net.rpcUrl).toBe('https://mainnet.sorobanrpc.com');
    expect(net.defaultOracle).toBe('CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M');
    expect(net.quoteAssets.map(assetToString)).toEqual([`USDC:${USDC_ISSUER}`, 'native']);
  });

  it('reads endpoint overrides from the environment and has no default testnet oracle', () => {
    expect(networkConfig('mainnet', { RPC_URL_MAINNET: 'https://rpc.example' }).rpcUrl).toBe('https://rpc.example');
    const testnet = networkConfig('testnet', { HORIZON_URL: 'https://h.example' });
    expect(testnet.horizonUrl).toBe('https://h.example');
    expect(testnet.passphrase).toBe(Networks.TESTNET);
    expect(testnet.defaultOracle).toBeNull();
  });
});
