/**
 * Shared by the setup modules (setup.ts, setup-fund.ts, setup-status.ts, setup-recover.ts,
 * setup-service.ts): the testnet chain handle, the project's stack, address checks, the key
 * lookup for service steps and the "is this our pool" check.
 */
import { join } from 'node:path';
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { Soroban, addr, readState, testnetSettings } from '@aegisfi/testnet-scripts';
import { BadRequest } from './errors.ts';
import { env, repoRoot } from './env.ts';
import { contractAddress, parseWith, stellarAccount } from './schemas.ts';

export const EXPLORER = 'https://stellar.expert/explorer/testnet';

export interface Stack {
  adapter: string;
  poolFactory: string;
  backstop: string;
  comet: string;
  rwa: { code: string; sac: string; issuer: string };
  usdc: string;
  blnd: string;
}

let soroban: Soroban | null = null;
export function chain(): Soroban {
  // A hosted copy has no .env: the public testnet endpoints are the defaults for reads. Anything set
  // explicitly wins, and `testnetSettings` still refuses a network other than testnet.
  soroban ??= new Soroban(
    testnetSettings({
      STELLAR_NETWORK: 'testnet',
      NETWORK_PASSPHRASE: Networks.TESTNET,
      RPC_URL: 'https://soroban-testnet.stellar.org',
      FRIENDBOT_URL: 'https://friendbot.stellar.org',
      ...env(),
    }),
  );
  return soroban;
}

/** The Phase 4 Blend stack and RWA (scripts/testnet/deployments/testnet.local.json + .env). */
export function stack(): Stack {
  try {
    return readStack();
  } catch (e) {
    // A hosted copy has no testnet stack (no .env, no deployments file): say so instead of a 500.
    throw new BadRequest(
      `The deploy flow needs this project's own testnet stack, which is not set up on this server (${e instanceof Error ? e.message : String(e)}). Run the app locally and follow the README to deploy.`,
    );
  }
}

function readStack(): Stack {
  const vars = env();
  testnetSettings(vars);
  const state = readState(join(repoRoot(), 'scripts', 'testnet', 'deployments', 'testnet.local.json'), false);
  const need = (k: string) => {
    const v = state[k];
    if (typeof v !== 'string' || !StrKey.isValidContract(v)) throw new Error(`Phase 4 state has no ${k}: run pnpm setup:pool first`);
    return v;
  };
  const issuerSecret = vars['RWA_ISSUER_SECRET'] ?? '';
  if (!/^S[A-Z2-7]{55}$/.test(issuerSecret)) throw new Error('RWA_ISSUER_SECRET is not set');
  const adapter = vars['AEGIS_ADAPTER_ID'] ?? '';
  if (!StrKey.isValidContract(adapter)) throw new Error('AEGIS_ADAPTER_ID is not set');
  return {
    adapter,
    poolFactory: need('poolFactory'),
    backstop: need('backstop'),
    comet: need('comet'),
    rwa: { code: vars['RWA_ASSET_CODE'] || 'AEGRWA', sac: need('rwaSac'), issuer: Keypair.fromSecret(issuerSecret).publicKey() },
    usdc: need('usdc'),
    blnd: need('blnd'),
  };
}


export function account(a: unknown): string {
  return parseWith(stellarAccount, a);
}
export function contract(a: unknown, what: string): string {
  return parseWith(contractAddress(what), a);
}

export function key(name: string): Keypair {
  const s = env()[name] ?? '';
  if (!/^S[A-Z2-7]{55}$/.test(s)) throw new Error(`${name} is not set`);
  return Keypair.fromSecret(s);
}

/** The pool was made by the AegisFi testnet factory and its oracle is the adapter. */
export async function assertAegisPool(c: Soroban, s: Stack, pool: string): Promise<void> {
  if ((await c.view(s.poolFactory, 'is_pool', addr(pool))) !== true) throw new BadRequest('not a pool made by the AegisFi testnet factory');
  const config = (await c.view(pool, 'get_config')) as { oracle: string };
  if (config.oracle !== s.adapter) throw new BadRequest('the pool does not use the AegisFi adapter as its oracle');
}

