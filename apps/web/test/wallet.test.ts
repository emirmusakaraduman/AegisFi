import { describe, expect, it } from 'vitest';
import { TESTNET_PASSPHRASE, isTestnetDetails } from '../components/wallet.ts';

describe('isTestnetDetails', () => {
  it('accepts the testnet passphrase, or the name when the passphrase is empty, and nothing else', () => {
    expect(isTestnetDetails({ network: 'TESTNET', networkPassphrase: TESTNET_PASSPHRASE })).toBe(true);
    expect(isTestnetDetails({ network: 'TESTNET', networkPassphrase: '' })).toBe(true);
    expect(isTestnetDetails({ network: 'PUBLIC', networkPassphrase: 'Public Global Stellar Network ; September 2015' })).toBe(false);
    expect(isTestnetDetails({ network: 'FUTURENET', networkPassphrase: '' })).toBe(false);
  });
});
