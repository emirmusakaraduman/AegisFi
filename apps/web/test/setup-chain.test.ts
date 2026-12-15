/**
 * Screen 4 against a fake chain: the wallet relay, the dev signer, the two
 * signing services and the route-level gates (locality, CSRF). No network.
 */
import { Account, Keypair, Networks, TransactionBuilder, nativeToScVal, rpc, xdr, type Transaction } from '@stellar/stellar-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const DEV = Keypair.random();
const USER = Keypair.random();
const ISSUER = Keypair.random();
const ADMIN = Keypair.random();
const WHALE = Keypair.random();

const STATE = {
  poolFactory: 'CC4U6X26T5NPTJG6DWHOOS5Y4HERI4574CHUCY7EQ5TQUPIULQFLGCME',
  backstop: 'CCJALFWAUFIIT2FAPPVQR6Z426TUYFPCYCBQ3XZV5LIOBZVM4SLWB7ZM',
  comet: 'CDMGDJO6O4I2LI7RRI6NIA4FKS4H3MK3AJRX6DMZ2GUUTGRWERNUBLDT',
  rwaSac: 'CCGVYV5B3IB7QX73T2FUWVGB2XUA32C2PDIKIE2IHSHG6TQN5TJF33WO',
  usdc: 'CB7LSXPDAUPX735OLJ2YBBXRM7Q64NWEZJA6BEZWFBWJC5EGJ6YUUL4Z',
  blnd: 'CACX5OZ4VDLFVTXQUHF6YTJBU2BYDIULUDG45QJFJD4XSPTBP4LFA3XP',
};
const ADAPTER = 'CAV4MT5HSEKFS2E2HW7OJUM4TH4CTPE6DGTBEO7ISA3TPPQASBYT7TOH';
const POOL = 'CBY6NMMS6JO3REVNCYFZPA5GSTUW4SV5RGIIMHOWZAQPJPENJNE3KS2L';
const OTHER = 'CAZOKR2Y5E2OSWSIBRVZMJ47RUTQPIGVWSAQ2UISGAVC46XKPGDG5PKI';

const ENV: Record<string, string> = {
  STELLAR_NETWORK: 'testnet',
  FRIENDBOT_URL: 'https://friendbot.invalid',
  AEGIS_ADAPTER_ID: ADAPTER,
  RWA_ISSUER_SECRET: ISSUER.secret(),
  ADMIN_SECRET: ADMIN.secret(),
  WHALE_SECRET: WHALE.secret(),
  WEB_DEV_SIGNER_SECRET: DEV.secret(),
  AEGIS_WEB_TESTNET_SERVICES: '1',
  AEGIS_WEB_DEV_SIGNER: '1',
};

/** What the fake chain answers and what it was asked to do. */
const chain = {
  funded: new Set<string>(),
  views: {} as Record<string, (contract: string, args: unknown[]) => unknown>,
  invoked: [] as { signer: string; contract: string; fn: string }[],
  sent: [] as Transaction[],
  /** What getTransaction answers (default: success, no return value). */
  txResult: null as null | { status: rpc.Api.GetTransactionStatus; returnValue?: xdr.ScVal },
};

vi.mock('../lib/server/env.ts', async (orig) => {
  const real = await orig<typeof import('../lib/server/env.ts')>();
  return {
    ...real,
    env: () => ENV,
    servicesEnabled: () => ENV['AEGIS_WEB_TESTNET_SERVICES'] === '1',
    devSignerEnabled: () => ENV['AEGIS_WEB_DEV_SIGNER'] === '1',
  };
});

vi.mock('@aegisfi/testnet-scripts', async (orig) => {
  const real = await orig<typeof import('@aegisfi/testnet-scripts')>();
  const { scValToNative } = await import('@stellar/stellar-sdk');
  class FakeSoroban {
    server = {
      getAccount: async (a: string) => {
        if (!chain.funded.has(a)) throw new Error('not found');
        return new Account(a, '100');
      },
      prepareTransaction: async (tx: Transaction) => tx,
      sendTransaction: async (tx: Transaction) => {
        chain.sent.push(tx);
        return { status: 'PENDING', hash: Buffer.from(tx.hash()).toString('hex') };
      },
      getTransaction: async () => chain.txResult ?? { status: rpc.Api.GetTransactionStatus.SUCCESS, returnValue: undefined },
    };
    async view(contract: string, fn: string, ...args: unknown[]) {
      const f = chain.views[fn];
      if (!f) throw new Error(`no view ${fn}`);
      return f(contract, args.map((a) => scValToNative(a as never)));
    }
    async invoke(signer: Keypair, contract: string, fn: string) {
      chain.invoked.push({ signer: signer.publicKey(), contract, fn });
      return { hash: `h${chain.invoked.length}`, returnValue: undefined };
    }
  }
  return { ...real, Soroban: FakeSoroban, testnetSettings: () => ({}), readState: () => ({ ...STATE }) };
});

const { BadRequest, exampleCard, recommendFor } = await import('../lib/server/analysis.ts');
const { applyEdits } = await import('../lib/server/params.ts');
const setup = await import('../lib/server/setup.ts');
const serviceRoute = await import('../app/api/setup/service/route.ts');
const devSignRoute = await import('../app/api/dev-sign/route.ts');
const submitRoute = await import('../app/api/setup/submit/route.ts');

const report = recommendFor({ card: exampleCard(), liquidationDays: 1, targetPoolSizeUsd: 1_000_000, usesAegisAdapter: true, liquidatorAuthorizationPlanned: true, referenceNavUsd: 1.08, backstopUsd: 62_500 });
const applied = applyEdits(report, {});
const PLAN = {
  minCollateral: String(applied.report.recommendations!.pool.min_collateral.onChain),
  rwaReserve: applied.report.recommendations!.rwaReserve.config,
  usdcReserve: applied.usdcReserve,
  adapter: applied.report.recommendations!.adapter.rwa.config,
};

beforeEach(() => {
  chain.funded = new Set([USER.publicKey(), DEV.publicKey()]);
  chain.invoked = [];
  chain.sent = [];
  chain.views = {
    is_pool: (_c, [p]) => p === POOL,
    get_config: (c) => ({ oracle: c === POOL ? ADAPTER : OTHER, status: 6, min_collateral: 0n }),
    authorized: () => false,
    balance: () => 0n,
    get_reserve_list: () => [],
    pool_data: () => ({ blnd: 0n, usdc: 0n, tokens: 0n }),
  };
  ENV['AEGIS_WEB_TESTNET_SERVICES'] = '1';
  ENV['AEGIS_WEB_DEV_SIGNER'] = '1';
});

function signedBy(xdrText: string, kp: Keypair): string {
  const tx = TransactionBuilder.fromXDR(xdrText, Networks.TESTNET) as Transaction;
  tx.sign(kp);
  return tx.toXDR();
}

/** A request the app's own page would send. */
function req(path: string, payload: unknown, headers: Record<string, string> = {}, host = 'localhost:3000') {
  return new Request(`http://${host}${path}`, {
    method: 'POST',
    headers: { host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin: `http://${host}`, ...headers },
    body: JSON.stringify(payload),
  });
}

describe('what the server prepares is what the page expects to sign', () => {
  it('every wallet step passes the client-side verifier, and a wrong-step XDR does not', async () => {
    const { expectedSetupTx } = await import('../lib/tx-expect.ts');
    const { verifyPreparedTx } = await import('../lib/verify-tx.ts');
    const s = setup.stack();
    const plan = setup.parsePlan(PLAN);
    const ctx = (pool: string | null) => ({ networkPassphrase: Networks.TESTNET, address: USER.publicKey(), stack: s, plan, pool });
    const steps = ['deploy', 'queue-usdc', 'set-usdc', 'queue-rwa', 'set-rwa', 'deposit', 'activate'] as const;
    const prepared: Record<string, Awaited<ReturnType<typeof setup.prepare>>> = {};
    for (const step of steps) {
      prepared[step] = await setup.prepare({ step, address: USER.publicKey(), plan: PLAN, pool: step === 'deploy' ? undefined : POOL });
      const want = expectedSetupTx(step, ctx(POOL))!;
      expect(verifyPreparedTx(prepared[step].xdr, prepared[step].networkPassphrase, want), step).toEqual({ ok: true });
    }
    // The XDR of one step handed back for another step is refused.
    const wrong = expectedSetupTx('set-usdc', ctx(POOL))!;
    expect(verifyPreparedTx(prepared['set-rwa']!.xdr, Networks.TESTNET, wrong)).toMatchObject({ ok: false });
  });
});

describe('prepare and relay', () => {
  it('prepares a wallet step with the wallet as source, relays it once signed', async () => {
    const p = await setup.prepare({ step: 'deploy', address: USER.publicKey(), plan: PLAN });
    const tx = TransactionBuilder.fromXDR(p.xdr, Networks.TESTNET) as Transaction;
    expect(tx.source).toBe(USER.publicKey());
    expect(p.networkPassphrase).toBe(Networks.TESTNET);
    await expect(setup.submit({ xdr: p.xdr })).rejects.toThrow('not signed');
    const res = await setup.submit({ xdr: signedBy(p.xdr, USER) });
    expect(res.hash).toBe(Buffer.from(tx.hash()).toString('hex'));
    expect(chain.sent).toHaveLength(1);
  });

  it('is not an open relay: a signed transaction it did not prepare is refused', async () => {
    const p = await setup.prepare({ step: 'activate', address: USER.publicKey(), plan: PLAN, pool: POOL });
    // Same source and sequence as a prepared step, a different operation.
    const foreign = new TransactionBuilder(new Account(USER.publicKey(), '100'), { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(setup.operationFor('set-usdc', setup.stack(), USER.publicKey(), setup.parsePlan(PLAN), POOL).op)
      .setTimeout(60)
      .build();
    foreign.sign(USER);
    await expect(setup.submit({ xdr: foreign.toXDR() })).rejects.toThrow('not a transaction this app prepared');
    expect(chain.sent).toHaveLength(0);
    // A raised fee still matches: the signer pays it.
    const raised = TransactionBuilder.fromXDR(p.xdr, Networks.TESTNET) as Transaction;
    const bumped = TransactionBuilder.cloneFrom(raised, { fee: String(Number(raised.fee) * 2), networkPassphrase: Networks.TESTNET }).build();
    bumped.sign(USER);
    await expect(setup.submit({ xdr: bumped.toXDR() })).resolves.toMatchObject({ value: null });
    // Anything else changed (here the time bounds) is a different transaction.
    const p2 = await setup.prepare({ step: 'activate', address: USER.publicKey(), plan: PLAN, pool: POOL });
    const other = TransactionBuilder.fromXDR(p2.xdr, Networks.TESTNET) as Transaction;
    const retimed = TransactionBuilder.cloneFrom(other, { fee: other.fee, networkPassphrase: Networks.TESTNET, timebounds: { minTime: 0, maxTime: 1 } }).build();
    retimed.sign(USER);
    await expect(setup.submit({ xdr: retimed.toXDR() })).rejects.toThrow('not a transaction this app prepared');
  });

  it('refuses unknown steps, bad addresses, unfunded wallets and missing pools', async () => {
    await expect(setup.prepare({ step: 'fund-lp', address: USER.publicKey(), plan: PLAN })).rejects.toThrow('unknown wallet step');
    await expect(setup.prepare({ step: 'deploy', address: 'GABC', plan: PLAN })).rejects.toThrow('Stellar account');
    await expect(setup.prepare({ step: 'deploy', address: Keypair.random().publicKey(), plan: PLAN })).rejects.toThrow('fund it first');
    await expect(setup.prepare({ step: 'set-rwa', address: USER.publicKey(), plan: PLAN })).rejects.toThrow('pool must be a contract');
    // A pool from another factory, or one priced by another oracle, gets no transaction.
    const OTHER_POOL = 'CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF';
    await expect(setup.prepare({ step: 'activate', address: USER.publicKey(), plan: PLAN, pool: OTHER_POOL })).rejects.toThrow('not a pool made by the AegisFi testnet factory');
  });

  it('deploys with a salt fixed by wallet and plan, and finds a pool whose answer was lost', async () => {
    const salt = setup.deploySalt(USER.publicKey(), setup.parsePlan(PLAN));
    expect(salt).toHaveLength(32);
    // Same plan, keys in another order: same hash. Another plan or wallet: another salt.
    const reordered = Object.fromEntries(Object.entries(PLAN).reverse());
    expect(setup.planHash(setup.parsePlan(reordered))).toBe(setup.planHash(setup.parsePlan(PLAN)));
    expect(setup.planHash(setup.parsePlan({ ...PLAN, minCollateral: '1' }))).not.toBe(setup.planHash(setup.parsePlan(PLAN)));
    expect(setup.deploySalt(DEV.publicKey(), setup.parsePlan(PLAN)).equals(salt)).toBe(false);
    const p = await setup.prepare({ step: 'deploy', address: USER.publicKey(), plan: PLAN });
    expect(Buffer.from(p.xdr, 'base64').includes(salt)).toBe(true);

    // Horizon: the wallet's operations, newest first; one deploy with another salt, then ours.
    const param = (v: xdr.ScVal, type: string) => ({ value: v.toXDR('base64'), type });
    const deployOp = (s: Buffer, hash: string) => ({
      type: 'invoke_host_function',
      transaction_hash: hash,
      transaction_successful: true,
      parameters: [
        param(nativeToScVal(STATE.poolFactory, { type: 'address' }), 'Address'),
        param(xdr.ScVal.scvSymbol('deploy'), 'Sym'),
        param(nativeToScVal(USER.publicKey(), { type: 'address' }), 'Address'),
        param(xdr.ScVal.scvString('AegisFi RWA (web)'), 'Str'),
        param(xdr.ScVal.scvBytes(s), 'Bytes'),
      ],
    });
    const records = [{ type: 'payment', transaction_hash: 'aa' }, deployOp(Buffer.alloc(32, 1), 'bb'), deployOp(salt, 'cc')];
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toContain(`/accounts/${USER.publicKey()}/operations?order=desc`);
      return new Response(JSON.stringify({ _embedded: { records } }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      chain.txResult = { status: rpc.Api.GetTransactionStatus.SUCCESS, returnValue: nativeToScVal(POOL, { type: 'address' }) };
      chain.views['is_pool'] = (_c, [a]) => a === POOL;
      expect(await setup.recover({ address: USER.publicKey(), plan: PLAN })).toEqual({ pool: POOL, hash: 'cc', detail: 'found the deploy of this plan' });
      // A plan never deployed: nothing found.
      expect((await setup.recover({ address: USER.publicKey(), plan: { ...PLAN, minCollateral: '1' } })).pool).toBeNull();
      // The RPC no longer has the result: point at the transaction instead.
      chain.txResult = { status: rpc.Api.GetTransactionStatus.NOT_FOUND };
      expect(await setup.recover({ address: USER.publicKey(), plan: PLAN })).toMatchObject({ pool: null, hash: 'cc' });
      // A return value that is not a factory pool is refused.
      chain.txResult = { status: rpc.Api.GetTransactionStatus.SUCCESS, returnValue: nativeToScVal(OTHER, { type: 'address' }) };
      await expect(setup.recover({ address: USER.publicKey(), plan: PLAN })).rejects.toThrow('did not return a factory pool');
    } finally {
      chain.txResult = null;
      vi.unstubAllGlobals();
    }
  });

  it('refuses a plan that changes the fixed USDC reserve base', () => {
    expect(() => setup.parsePlan({ ...PLAN, usdcReserve: { ...PLAN.usdcReserve, c_factor: 10_000_000 } })).toThrow('USDC reserve: c_factor');
    expect(() => setup.parsePlan({ ...PLAN, usdcReserve: { ...PLAN.usdcReserve, supply_cap: '1' } })).toThrow('USDC reserve: supply_cap');
    expect(() => setup.parsePlan({ ...PLAN, rwaReserve: { ...PLAN.rwaReserve, supply_cap: '1e9' } })).toThrow('supply_cap');
  });
});

describe('dev signer', () => {
  it('signs a step it prepared for itself, nothing else', async () => {
    const p = await setup.prepare({ step: 'deploy', address: DEV.publicKey(), plan: PLAN });
    const signed = setup.devSign({ xdr: p.xdr });
    expect((TransactionBuilder.fromXDR(signed.xdr, Networks.TESTNET) as Transaction).signatures).toHaveLength(1);
    const own = new TransactionBuilder(new Account(DEV.publicKey(), '500'), { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(setup.operationFor('activate', setup.stack(), DEV.publicKey(), setup.parsePlan(PLAN), POOL).op)
      .setTimeout(60)
      .build();
    expect(() => setup.devSign({ xdr: own.toXDR() })).toThrow('only transactions this app prepared');
    const forUser = await setup.prepare({ step: 'deploy', address: USER.publicKey(), plan: PLAN });
    expect(() => setup.devSign({ xdr: forUser.xdr })).toThrow('only its own');
  });
});

describe('services', () => {
  it('authorize: only factory pools that use the adapter, once', async () => {
    await expect(setup.serviceAuthorize({ pool: OTHER })).rejects.toThrow('not a pool made by');
    chain.views['is_pool'] = () => true;
    await expect(setup.serviceAuthorize({ pool: OTHER })).rejects.toThrow('AegisFi adapter');
    await expect(setup.serviceAuthorize({ pool: POOL })).resolves.toEqual({ hash: 'h1' });
    expect(chain.invoked).toEqual([{ signer: ISSUER.publicKey(), contract: STATE.rwaSac, fn: 'set_authorized' }]);
    chain.views['authorized'] = () => true;
    await expect(setup.serviceAuthorize({ pool: POOL })).resolves.toEqual({ hash: null });
    expect(chain.invoked).toHaveLength(1);
  });

  it('fund-lp: mints, joins and sends the missing LP; nothing if the wallet holds enough', async () => {
    const admin = (await import('@stellar/stellar-sdk')).Asset;
    // The admin must be the issuer of the stack's BLND/USDC.
    await expect(setup.serviceFundLp({ address: USER.publicKey() })).rejects.toThrow('ADMIN_SECRET is not the issuer');
    STATE.blnd = new admin('BLND', ADMIN.publicKey()).contractId(Networks.TESTNET);
    STATE.usdc = new admin('USDC', ADMIN.publicKey()).contractId(Networks.TESTNET);
    await setup.serviceFundLp({ address: USER.publicKey() });
    expect(chain.invoked.map((c) => `${c.fn}@${c.signer === ADMIN.publicKey() ? 'admin' : 'whale'}`)).toEqual(['mint@admin', 'mint@admin', 'join_pool@whale', 'transfer@whale']);
    chain.invoked = [];
    chain.views['balance'] = () => 500_010_000_000n;
    await expect(setup.serviceFundLp({ address: USER.publicKey() })).resolves.toMatchObject({ hashes: [] });
    expect(chain.invoked).toEqual([]);
  });

  it('both are off unless enabled', async () => {
    ENV['AEGIS_WEB_TESTNET_SERVICES'] = '0';
    await expect(setup.serviceAuthorize({ pool: POOL })).rejects.toThrow('services are off');
    await expect(setup.serviceFundLp({ address: USER.publicKey() })).rejects.toThrow('services are off');
  });
});

describe('status and friendbot', () => {
  it('refuses a "pool" whose reserve list is not Blend-shaped', async () => {
    chain.views['get_reserve_list'] = () => Array.from({ length: 65 }, () => STATE.usdc);
    await expect(setup.status({ pool: POOL })).rejects.toThrow('not a Blend pool');
  });

  it('does not call friendbot for an existing account', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    await expect(setup.fund({ address: USER.publicKey() })).resolves.toEqual({ funded: false });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('routes: local and same-origin only', () => {
  it('a page on another site cannot trigger a service (CSRF)', async () => {
    const attacks = [
      // text/plain is a "simple" request: no preflight, and the browser sends Host: localhost.
      req('/api/setup/service', { action: 'authorize', pool: POOL }, { 'content-type': 'text/plain', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }),
      req('/api/setup/service', { action: 'authorize', pool: POOL }, { 'content-type': 'text/plain' }),
      req('/api/setup/service', { action: 'authorize', pool: POOL }, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }),
      req('/api/setup/service', { action: 'authorize', pool: POOL }, { 'sec-fetch-site': 'same-site' }),
      req('/api/setup/service', { action: 'authorize', pool: POOL }, { origin: 'null' }),
    ];
    for (const r of attacks) {
      const res = await serviceRoute.POST(r);
      expect(res.status).toBe(400);
    }
    expect(chain.invoked).toEqual([]);
  });

  it('a request to another host name (DNS rebinding, LAN) is refused', async () => {
    // Every route refuses a Host that is not this server, before reading the body.
    const res = await serviceRoute.POST(req('/api/setup/service', { action: 'authorize', pool: POOL }, {}, 'rebind.example:3000'));
    expect(res.status).toBe(421);
    expect(((await res.json()) as { error: string }).error).toBe('unknown host');
    const dev = await devSignRoute.POST(req('/api/dev-sign', { xdr: 'x' }, {}, '192.168.1.5:3000'));
    expect(dev.status).toBe(421);
    const submit = await submitRoute.POST(req('/api/setup/submit', { xdr: 'x' }, {}, 'rebind.example'));
    expect(submit.status).toBe(421);
  });

  it('the app\'s own page gets through', async () => {
    const res = await serviceRoute.POST(req('/api/setup/service', { action: 'authorize', pool: POOL }));
    expect(res.status).toBe(200);
    const p = await setup.prepare({ step: 'deploy', address: DEV.publicKey(), plan: PLAN });
    const signed = await devSignRoute.POST(req('/api/dev-sign', { xdr: p.xdr }));
    expect(signed.status).toBe(200);
    const sent = await submitRoute.POST(req('/api/setup/submit', (await signed.json()) as object));
    expect(sent.status).toBe(200);
  });

  it('bodies over the limit are refused before parsing', async () => {
    const res = await submitRoute.POST(req('/api/setup/submit', { xdr: 'x'.repeat(2_000_001) }));
    expect(res.status).toBe(400);
    expect(BadRequest).toBeDefined();
  });
});
