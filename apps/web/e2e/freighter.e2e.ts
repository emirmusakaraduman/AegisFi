/**
 * End-to-end test of the Freighter path on Stellar testnet, in the installed
 * Google Chrome, driving the real UI (screens 1 → 4).
 *
 * Freighter's extension talks to the page only through window.postMessage:
 * @stellar/varial-sdk 7.0.0 (the renamed freighter-api) posts
 *   { source: 'FREIGHTER_EXTERNAL_MSG_REQUEST', messageId, type, ... }
 * and waits for
 *   { source: 'FREIGHTER_EXTERNAL_MSG_RESPONSE', messagedId, ...payload }
 * (`messagedId` is the library's own spelling). The fake below answers that
 * protocol the way the extension's content script does, and signs in Node with
 * a fresh testnet key made for this run. The app's code (components/wallet.ts,
 * varial-sdk itself) runs unchanged; only the extension is replaced.
 *
 * Covered: not installed, wrong network, a rejected signature then a resumed
 * setup, all ten steps on testnet, the pool read back from the chain.
 *
 * Run (dev server on http://127.0.0.1:3000):
 *   node apps/web/e2e/freighter.e2e.ts
 * Env: AEGIS_E2E_URL (default http://127.0.0.1:3000), AEGIS_E2E_HEADED=1.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Account, BASE_FEE, Contract, Keypair, Networks, TransactionBuilder, rpc, scValToNative, type Transaction } from '@stellar/stellar-sdk';
import { chromium, type BrowserContext, type Page } from 'playwright-core';

const URL_ = process.env['AEGIS_E2E_URL'] ?? 'http://127.0.0.1:3000';
const RPC = 'https://soroban-testnet.stellar.org';
const PUBLIC_PASSPHRASE = 'Public Global Stellar Network ; September 2015';

interface FakeState {
  installed: boolean;
  passphrase: string;
  rejectNextSign: boolean;
  requests: { type: string; accountToSign?: string; networkPassphrase?: string }[];
  signed: number;
  /** Signs with this key instead (the user switched accounts in the extension). */
  signWith: Keypair | null;
  /** Broken expectations seen inside the fake: it never throws, so the page always gets an answer. */
  violations: string[];
}

/** Runs in the page before any app script: the content-script half of the fake extension. */
const CONTENT_SCRIPT = `
window.addEventListener('message', async (ev) => {
  if (ev.source !== window || !ev.data || ev.data.source !== 'FREIGHTER_EXTERNAL_MSG_REQUEST') return;
  const res = await window.__fakeFreighter(ev.data);
  if (res === null) return; // not installed: nobody answers
  window.postMessage({ source: 'FREIGHTER_EXTERNAL_MSG_RESPONSE', messagedId: ev.data.messageId, ...res }, window.location.origin);
});
`;

/** The background half: what the extension answers for each request type. */
function backgroundFor(kp: Keypair, state: FakeState) {
  return (msg: Record<string, unknown>): Record<string, unknown> | null => {
    if (!state.installed) return null;
    const type = String(msg['type']);
    state.requests.push({ type, accountToSign: msg['accountToSign'] as string | undefined, networkPassphrase: msg['networkPassphrase'] as string | undefined });
    switch (type) {
      case 'REQUEST_CONNECTION_STATUS':
        return { isConnected: true };
      case 'REQUEST_ALLOWED_STATUS':
        return { isAllowed: true };
      case 'REQUEST_ACCESS':
      case 'REQUEST_PUBLIC_KEY':
        return { publicKey: kp.publicKey() };
      case 'REQUEST_NETWORK_DETAILS': {
        const testnet = state.passphrase === Networks.TESTNET;
        return {
          networkDetails: {
            network: testnet ? 'TESTNET' : 'PUBLIC',
            networkName: testnet ? 'Test Net' : 'Main Net',
            networkUrl: testnet ? 'https://horizon-testnet.stellar.org' : 'https://horizon.stellar.org',
            networkPassphrase: state.passphrase,
            sorobanRpcUrl: testnet ? RPC : undefined,
          },
        };
      }
      case 'SUBMIT_TRANSACTION': {
        if (state.rejectNextSign) {
          state.rejectNextSign = false;
          return { signedTransaction: '', signerAddress: '', apiError: { code: -4, message: 'The user rejected this request.' } };
        }
        // What Freighter checks before showing the signing window.
        const passphrase = String(msg['networkPassphrase'] ?? '');
        if (passphrase !== state.passphrase) return { apiError: { code: -3, message: 'Network mismatch' } };
        if (msg['accountToSign'] !== kp.publicKey()) return { apiError: { code: -3, message: 'Account mismatch' } };
        let tx: Transaction;
        try {
          tx = TransactionBuilder.fromXDR(String(msg['transactionXdr']), passphrase) as Transaction;
        } catch {
          state.violations.push('the app sent an XDR that does not parse');
          return { apiError: { code: -1, message: 'bad transaction' } };
        }
        if (tx.source !== kp.publicKey()) state.violations.push(`the app asked to sign a transaction from ${tx.source}`);
        const signer = state.signWith ?? kp;
        tx.sign(signer);
        state.signed++;
        return { signedTransaction: tx.toXDR(), signerAddress: signer.publicKey() };
      }
      default:
        return { apiError: { code: -1, message: `fake Freighter: ${type} not implemented` } };
    }
  };
}

async function newPage(ctx: BrowserContext): Promise<Page> {
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.error('[page error]', e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') console.error('[console]', m.text());
  });
  return page;
}

async function toScreen4(page: Page): Promise<void> {
  await page.goto(`${URL_}/workbench`);
  await page.getByRole('button', { name: /saved USTRY card/ }).first().click();
  await page.getByRole('button', { name: /Next: parameters/ }).click();
  // USTRY: the engine asks for the issuer's NAV and the backstop (NEEDS_INPUT) until they are given.
  await page.getByLabel(/Issuer NAV/).fill('1.08');
  await page.getByLabel(/Pool backstop/).fill('62500');
  await page.getByRole('button', { name: 'Recompute' }).click();
  await page.getByText(/the most anyone can borrow/).first().waitFor({ timeout: 30_000 });
  const next = page.getByRole('button', { name: /Next: stress test/ });
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Next: stress test') && !b.disabled), null, { timeout: 15_000 });
  await next.click();
  await page.getByText("YieldBlox, replayed").filter({ visible: true }).first().waitFor({ timeout: 60_000 });
  await page.getByRole('button', { name: /Next: deploy on testnet/ }).click();
  await page.getByRole('button', { name: 'Connect Freighter' }).waitFor({ timeout: 30_000 });
}

/** Steps in the list: "done" / "error" / "running" / "pending", in order. */
async function stepStates(page: Page): Promise<{ title: string; state: string; text: string }[]> {
  return page.$$eval('ol.steps li', (lis) =>
    lis.map((li) => {
      const text = (li as HTMLElement).innerText.replace(/\s+/g, ' ').trim();
      const state = ['done', 'error', 'running'].find((c) => li.classList.contains(c)) ?? 'pending';
      return { title: text.slice(0, 60), state, text };
    }),
  );
}

async function waitSteps(page: Page, until: (s: { title: string; state: string; text: string }[]) => boolean, timeoutMs: number, failOnError = true): Promise<{ title: string; state: string; text: string }[]> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const s = await stepStates(page);
    if (until(s)) return s;
    const bad = s.find((x) => x.state === 'error');
    if (failOnError && bad) throw new Error(`step failed: ${bad.text}`);
    if (Date.now() > end) throw new Error(`timed out; steps: ${JSON.stringify(s.map((x) => `${x.state}:${x.title}`))}`);
    await page.waitForTimeout(1_000);
  }
}

async function view(source: string, contract: string, fn: string): Promise<unknown> {
  const server = new rpc.Server(RPC);
  const tx = new TransactionBuilder(new Account(source, '0'), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET }).addOperation(new Contract(contract).call(fn)).setTimeout(30).build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error(`${fn} failed`);
  return scValToNative(sim.result.retval);
}

/** The fake speaks the protocol of this varial-sdk version; a new version must be re-read before trusting the test. */
const PROTOCOL_VERSION = '7.0.0';

async function main(): Promise<void> {
  const installed = (createRequire(import.meta.url)('@stellar/varial-sdk/package.json') as { version: string }).version;
  assert.equal(installed, PROTOCOL_VERSION, `@stellar/varial-sdk is ${installed}; re-check its postMessage protocol and update the fake`);
  const kp = Keypair.random();
  const state: FakeState = { installed: false, passphrase: Networks.TESTNET, rejectNextSign: false, requests: [], signed: 0, signWith: null, violations: [] };
  const browser = await chromium.launch({ channel: 'chrome', headless: process.env['AEGIS_E2E_HEADED'] !== '1' });
  const ctx = await browser.newContext();
  await ctx.exposeBinding('__fakeFreighter', (_src, msg: Record<string, unknown>) => backgroundFor(kp, state)(msg));
  await ctx.addInitScript(CONTENT_SCRIPT);
  const page = await newPage(ctx);
  const t0 = Date.now();
  const log = (m: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)} s] ${m}`);

  try {
    log(`wallet for this run: ${kp.publicKey()}`);
    await toScreen4(page);
    log('screens 1-3 ok, on screen 4');

    // 1. Not installed: the SDK times out after 2 s and the app says so.
    await page.getByRole('button', { name: 'Connect Freighter' }).click();
    await page.getByText(/Freighter is not installed/).filter({ visible: true }).first().waitFor({ timeout: 10_000 });
    log('not installed → clear message');

    // 2. Installed but on mainnet: refused before any transaction is built.
    state.installed = true;
    state.passphrase = PUBLIC_PASSPHRASE;
    await page.getByRole('button', { name: 'Connect Freighter' }).click();
    await page.getByText(/Freighter is on the wrong network/).filter({ visible: true }).first().waitFor({ timeout: 10_000 });
    assert.equal(state.signed, 0);
    log('mainnet wallet → refused');

    // 3. Testnet: connects with the extension's address.
    state.passphrase = Networks.TESTNET;
    await page.getByRole('button', { name: 'Connect Freighter' }).click();
    await page.getByText(`${kp.publicKey().slice(0, 6)}`, { exact: false }).first().waitFor({ timeout: 10_000 });
    const label = await page.locator('body').innerText();
    assert.ok(label.includes('Freighter'), 'wallet label should say Freighter');
    log('connected');

    // Nothing runs before the approval box is ticked.
    const startBtn = page.getByRole('button', { name: /Start setup/ });
    assert.equal(await startBtn.isDisabled(), true, 'Start must be disabled until approved');
    await page.getByRole('checkbox', { name: /I approve creating this pool/ }).check();

    // 4. The user rejects the first signature (deploy).
    state.rejectNextSign = true;
    await startBtn.click();
    let steps = await waitSteps(page, (s) => s.some((x) => x.state === 'error'), 120_000, false);
    const failed = steps.find((x) => x.state === 'error')!;
    assert.match(failed.text, /Deploy the pool/);
    assert.match(failed.text, /rejected/);
    assert.equal(state.signed, 0);
    log(`rejection shown on "${failed.title}"`);

    // 5. The user switches the extension to mainnet mid-setup: Freighter refuses, nothing is signed.
    state.passphrase = PUBLIC_PASSPHRASE;
    await page.getByRole('button', { name: /Continue setup/ }).click();
    steps = await waitSteps(page, (s) => s.some((x) => x.state === 'error' && /mismatch/i.test(x.text)), 60_000, false);
    assert.equal(state.signed, 0);
    log('network switched to mainnet → refused, nothing signed');
    state.passphrase = Networks.TESTNET;

    // 6. The user switches to another account in the extension: the app names it, nothing reaches the chain.
    state.signWith = Keypair.random();
    await page.getByRole('button', { name: /Continue setup/ }).click();
    steps = await waitSteps(page, (s) => s.some((x) => x.state === 'error' && /not the connected/.test(x.text)), 60_000, false);
    assert.match(steps.find((x) => x.state === 'error')!.text, /Deploy the pool/);
    state.signed = 0;
    state.signWith = null;
    log('signed by another account → named, not submitted');

    // 7. Continue: all ten steps, each wallet step signed in "Freighter".
    await page.getByRole('button', { name: /Continue setup/ }).click();
    steps = await waitSteps(page, (s) => s.length >= 10 && s.every((x) => x.state === 'done'), 360_000);
    log(`all ${steps.length} steps done, ${state.signed} signatures`);
    assert.equal(state.signed, 7, 'deploy, 2×USDC, 2×RWA, deposit, activate');
    const signs = state.requests.filter((r) => r.type === 'SUBMIT_TRANSACTION');
    assert.ok(signs.every((r) => r.networkPassphrase === Networks.TESTNET && r.accountToSign === kp.publicKey()), 'every signing request names testnet and the wallet');

    assert.deepEqual(state.violations, []);

    // 8. Read the pool back from the chain, independently of the app.
    // Progress is saved per wallet and plan: aegisfi.setup.<address>.<plan hash>.
    const pool = await page.evaluate((addr) => {
      const key = Object.keys(localStorage).find((k) => k.startsWith(`aegisfi.setup.${addr}.`));
      // The page stores { v, data } (a schema version around the progress).
      const saved = JSON.parse((key && localStorage.getItem(key)) || '{}') as { data?: { pool?: string }; pool?: string };
      return (saved.data?.pool ?? saved.pool) as string;
    }, kp.publicKey());
    assert.match(pool, /^C[A-Z2-7]{55}$/);
    const config = (await view(kp.publicKey(), pool, 'get_config')) as { oracle: string; status: number };
    const admin = await view(kp.publicKey(), pool, 'get_admin');
    const adapter = (await page.evaluate(() => fetch('/api/setup/info').then((r) => r.json()))) as { stack: { adapter: string } };
    assert.equal(admin, kp.publicKey(), 'the Freighter account is the pool admin');
    assert.equal(config.oracle, adapter.stack.adapter, 'the pool prices through the AegisFi adapter');
    assert.equal(Number(config.status), 0, 'the pool is active');
    log(`pool ${pool}: admin = Freighter account, oracle = adapter, status 0`);
    await page.getByText("On chain").filter({ visible: true }).first().waitFor({ timeout: 30_000 });
    console.log(JSON.stringify({ ok: true, wallet: kp.publicKey(), pool, signatures: state.signed, seconds: Math.round((Date.now() - t0) / 1000) }));
  } catch (e) {
    console.error(`screenshot: ${join(tmpdir(), 'aegisfi-freighter-e2e-failure.png')}`);
    await page.screenshot({ path: join(tmpdir(), 'aegisfi-freighter-e2e-failure.png'), fullPage: true }).catch(() => undefined);
    throw e;
  } finally {
    await browser.close();
  }
}

await main();
