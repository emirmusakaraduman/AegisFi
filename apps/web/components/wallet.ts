/**
 * Wallets that can sign the setup transactions. Freighter is the real one;
 * the dev signer (local development only) signs on the server with a testnet
 * key from .env, so the flow can be exercised without a browser extension.
 * The Freighter API is loaded only when a connection is attempted (`freighter()`), so pages
 * that never connect a wallet do not pay for it.
 */
import { post } from './api.ts';

export const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';

/** Freighter answered, but it is not on testnet. */
export class WrongNetworkError extends Error {}

export interface Wallet {
  kind: 'freighter' | 'dev';
  label: string;
  address: string;
  sign(xdr: string): Promise<string>;
}

const freighter = () => import('@stellar/varial-sdk');

/** Testnet by passphrase; some Freighter builds leave the passphrase empty and only name the network. */
export function isTestnetDetails(net: { network?: string; networkPassphrase?: string }): boolean {
  if (net.networkPassphrase) return net.networkPassphrase === TESTNET_PASSPHRASE;
  return /^testnet$/i.test(net.network ?? '');
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function connectFreighter(): Promise<Wallet> {
  const { getAddress, getNetworkDetails, isConnected, requestAccess, signTransaction } = await freighter();
  // The extension's first answer after a disconnect can be late or missing: ask twice before giving up.
  let conn = await isConnected();
  if (conn.error || !conn.isConnected) {
    await wait(400);
    conn = await isConnected();
  }
  // freighter-api gets no answer within 2 s: no extension, or the extension may not run on this site.
  if (conn.error || !conn.isConnected) {
    throw new Error("Freighter is not installed in this browser (or it isn't allowed on this site). Install it from freighter.app (Chrome Web Store), set its site access to all sites, then reload this page.");
  }
  let access = await requestAccess();
  // Connecting again after a disconnect: the site is already allowed, so the address can be read directly.
  if (access.error || !access.address) {
    const known = await getAddress();
    if (!known.error && known.address) access = { ...access, address: known.address, error: undefined } as typeof access;
  }
  if (access.error || !access.address) throw new Error(access.error?.message ?? 'Freighter did not share an address. Open the extension, unlock it, and try again.');
  const net = await getNetworkDetails();
  if (net.error) throw new Error(net.error.message);
  if (!isTestnetDetails(net)) throw new WrongNetworkError(`Freighter is on ${net.network}. Switch it to Testnet: AegisFi deploys on testnet only.`);
  const address = access.address;
  return {
    kind: 'freighter',
    label: 'Freighter',
    address,
    async sign(xdr) {
      const res = await signTransaction(xdr, { networkPassphrase: TESTNET_PASSPHRASE, address });
      if (res.error) throw new Error(res.error.message || 'Signing was rejected in Freighter.');
      // The account selected in the extension can change after connecting; a signature from another key would only fail on chain, unexplained.
      if (res.signerAddress && res.signerAddress !== address) {
        throw new Error(`Freighter signed with ${res.signerAddress.slice(0, 6)}…, not the connected ${address.slice(0, 6)}…. Select that account in Freighter, or disconnect and connect again.`);
      }
      if (!res.signedTxXdr) throw new Error('Freighter returned no signed transaction.');
      return res.signedTxXdr;
    },
  };
}

/** The network Freighter is on right now: true = testnet. Null when it cannot be read. */
export async function freighterOnTestnet(): Promise<boolean | null> {
  try {
    const { getNetworkDetails } = await freighter();
    const net = await getNetworkDetails();
    return net.error ? null : isTestnetDetails(net);
  } catch {
    return null;
  }
}

export function devWallet(address: string): Wallet {
  return {
    kind: 'dev',
    label: 'Local test signer',
    address,
    async sign(xdr) {
      return (await post<{ xdr: string }>('/api/dev-sign', { xdr })).xdr;
    },
  };
}
