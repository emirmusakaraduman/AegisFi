import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { Networks, StrKey, scValToNative } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { EnvFile, updateEnvContent } from '../src/env-file.ts';
import { instanceWasmHash, sep40AssetScVal, testnetSettings, u32ScVal, wasmHash } from '../src/soroban.ts';

describe('updateEnvContent', () => {
  const example = ['# comment', 'STELLAR_NETWORK=testnet', '# MOCK_ORACLE_ID=commented', 'MOCK_ORACLE_ID=', 'AEGIS_ADAPTER_ID=', ''].join('\n');

  it('replaces existing keys in place and keeps comments and order', () => {
    const out = updateEnvContent(example, { MOCK_ORACLE_ID: 'CMOCK', AEGIS_ADAPTER_ID: 'CADAPTER' });
    expect(out).toBe(['# comment', 'STELLAR_NETWORK=testnet', '# MOCK_ORACLE_ID=commented', 'MOCK_ORACLE_ID=CMOCK', 'AEGIS_ADAPTER_ID=CADAPTER', ''].join('\n'));
  });

  it('appends missing keys once, at the end', () => {
    const out = updateEnvContent(example, { MOCK_ORACLE_WASM_HASH: 'abc' });
    expect(out.endsWith('AEGIS_ADAPTER_ID=\nMOCK_ORACLE_WASM_HASH=abc\n')).toBe(true);
    expect(updateEnvContent(out, { MOCK_ORACLE_WASM_HASH: 'def' }).match(/MOCK_ORACLE_WASM_HASH=/g)).toHaveLength(1);
  });

  it('keeps CRLF line endings', () => {
    expect(updateEnvContent('A=1\r\nB=2\r\n', { B: '3' })).toBe('A=1\r\nB=3\r\n');
  });

  it('rejects invalid keys and multi-line values', () => {
    expect(() => updateEnvContent('', { 'BAD-KEY': 'x' })).toThrow(/Invalid env key/);
    expect(() => updateEnvContent('', { KEY: 'a\nb' })).toThrow(/line break/);
  });

  it('EnvFile creates .env from the example once and round-trips values', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aegis-env-'));
    writeFileSync(join(dir, '.env.example'), example);
    const env = new EnvFile(join(dir, '.env'));
    expect(env.ensureFrom(join(dir, '.env.example'))).toBe(true);
    expect(env.ensureFrom(join(dir, '.env.example'))).toBe(false);
    env.set({ MOCK_ORACLE_ID: 'CMOCK' });
    expect(env.read()['MOCK_ORACLE_ID']).toBe('CMOCK');
    expect(readFileSync(join(dir, '.env.example'), 'utf8')).toBe(example);
  });
});

describe('testnetSettings', () => {
  const ok = {
    STELLAR_NETWORK: 'testnet',
    NETWORK_PASSPHRASE: Networks.TESTNET,
    RPC_URL: 'https://soroban-testnet.stellar.org',
    FRIENDBOT_URL: 'https://friendbot.stellar.org',
  };

  it('accepts the testnet settings from .env.example', () => {
    expect(testnetSettings(ok)).toEqual({ rpcUrl: ok.RPC_URL, passphrase: Networks.TESTNET, friendbotUrl: ok.FRIENDBOT_URL });
    const example = parseEnv(readFileSync(new URL('../../../.env.example', import.meta.url), 'utf8'));
    expect(testnetSettings(example).passphrase).toBe(Networks.TESTNET);
    // The deploy script writes these keys; they must exist in the example.
    for (const key of ['ADMIN_SECRET', 'MOCK_ORACLE_ID', 'MOCK_ORACLE_WASM_HASH', 'AEGIS_ADAPTER_ID', 'AEGIS_ADAPTER_WASM_HASH', 'MULTISIG_ADMIN_ACCOUNT', 'MULTISIG_THRESHOLD', 'MULTISIG_SIGNER_SECRETS']) {
      expect(example).toHaveProperty(key);
    }
  });

  it('refuses mainnet and anything else', () => {
    expect(() => testnetSettings({ ...ok, STELLAR_NETWORK: 'mainnet' })).toThrow(/must be "testnet"/);
    expect(() => testnetSettings({ ...ok, NETWORK_PASSPHRASE: Networks.PUBLIC })).toThrow(/testnet passphrase/);
    expect(() => testnetSettings({ ...ok, RPC_URL: '' })).toThrow(/RPC_URL/);
  });
});

describe('Soroban values', () => {
  it('encodes SEP-40 assets as Vec[Symbol(variant), value]', () => {
    expect(scValToNative(sep40AssetScVal({ kind: 'other', symbol: 'USD' }))).toEqual(['Other', 'USD']);
    const sac = StrKey.encodeContract(Buffer.alloc(32, 1));
    expect(scValToNative(sep40AssetScVal({ kind: 'stellar', address: sac }))).toEqual(['Stellar', sac]);
    // stellar-sdk 17 ScVal is a tagged union; SEP-51 JSON names the arm.
    expect(JSON.parse(JSON.stringify(u32ScVal(14)))).toEqual({ u32: 14 });
  });

  it('hashes wasm like Soroban (SHA-256)', () => {
    // SHA-256 of the empty input.
    expect(wasmHash(new Uint8Array())).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('reads the wasm hash from an instance entry (SEP-51 JSON)', () => {
    const hash = 'a3e4943baec1378e391013dd4a8042a55c7f192c94eee9cb2991f5c5eebc6dd6';
    expect(instanceWasmHash({ contract_data: { val: { contract_instance: { executable: { wasm: hash }, storage: [] } } } })).toBe(hash);
    expect(instanceWasmHash({ contract_data: { val: { contract_instance: { executable: 'stellar_asset' } } } })).toBeNull();
    expect(() => instanceWasmHash({ account: {} })).toThrow(/not a contract instance/);
  });
});
