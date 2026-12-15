/**
 * Service steps (opt-in, local requests only): minting BLND:USDC LP for the backstop from the
 * project's testnet tokens, and the RWA issuer authorizing the pool on the SAC. A real deployment
 * needs the issuer to do the latter.
 */
import { Asset, Networks, xdr } from '@stellar/stellar-sdk';
import { BACKSTOP_LP, addr, i128 } from '@aegisfi/testnet-scripts';
import { BadRequest } from './errors.ts';
import { servicesEnabled } from './env.ts';
import { addressBody, asRecord, parseWith } from './schemas.ts';
import { assertAegisPool, chain, contract, key, stack } from './setup-common.ts';

/** Service: give the wallet BACKSTOP_LP of BLND:USDC LP, unless it already holds that much. */
export async function serviceFundLp(raw: unknown): Promise<{ hashes: string[]; lp: string }> {
  if (!servicesEnabled()) throw new BadRequest('testnet services are off (AEGIS_WEB_TESTNET_SERVICES=1)');
  const to = parseWith(addressBody, asRecord(raw)).address;
  const s = stack();
  const c = chain();
  const held = BigInt(String(await c.view(s.comet, 'balance', addr(to))));
  if (held >= BACKSTOP_LP.lp) return { hashes: [], lp: held.toString() };
  const admin = key('ADMIN_SECRET');
  const whale = key('WHALE_SECRET');
  const blnd = new Asset('BLND', admin.publicKey());
  const usdc = new Asset('USDC', admin.publicKey());
  if (blnd.contractId(Networks.TESTNET) !== s.blnd || usdc.contractId(Networks.TESTNET) !== s.usdc) throw new Error('ADMIN_SECRET is not the issuer of the Phase 4 BLND/USDC');
  const hashes: string[] = [];
  const whaleLp = BigInt(String(await c.view(s.comet, 'balance', addr(whale.publicKey()))));
  if (whaleLp < BACKSTOP_LP.lp) {
    hashes.push((await c.invoke(admin, s.blnd, 'mint', [addr(whale.publicKey()), i128(BACKSTOP_LP.maxIn[0]!)], 'mint BLND')).hash);
    hashes.push((await c.invoke(admin, s.usdc, 'mint', [addr(whale.publicKey()), i128(BACKSTOP_LP.maxIn[1]!)], 'mint USDC')).hash);
    hashes.push((await c.invoke(whale, s.comet, 'join_pool', [i128(BACKSTOP_LP.lp), xdr.ScVal.scvVec(BACKSTOP_LP.maxIn.map((v) => i128(v))), addr(whale.publicKey())], 'comet join_pool')).hash);
  }
  hashes.push((await c.invoke(whale, s.comet, 'transfer', [addr(whale.publicKey()), addr(to), i128(BACKSTOP_LP.lp - held)], 'LP transfer')).hash);
  return { hashes, lp: String(await c.view(s.comet, 'balance', addr(to))) };
}

/**
 * Service: the RWA issuer (SAC admin) authorizes the pool, so the AUTH_REQUIRED
 * token can enter it. Only pools made by our factory whose oracle is the adapter.
 */
export async function serviceAuthorize(raw: unknown): Promise<{ hash: string | null }> {
  if (!servicesEnabled()) throw new BadRequest('testnet services are off (AEGIS_WEB_TESTNET_SERVICES=1)');
  const pool = contract(asRecord(raw)['pool'], 'pool');
  const s = stack();
  const c = chain();
  await assertAegisPool(c, s, pool);
  if ((await c.view(s.rwa.sac, 'authorized', addr(pool))) === true) return { hash: null };
  const issuer = key('RWA_ISSUER_SECRET');
  if (issuer.publicKey() !== s.rwa.issuer) throw new Error('RWA_ISSUER_SECRET changed');
  const { hash } = await c.invoke(issuer, s.rwa.sac, 'set_authorized', [addr(pool), xdr.ScVal.scvBool(true)], 'set_authorized pool');
  return { hash };
}
