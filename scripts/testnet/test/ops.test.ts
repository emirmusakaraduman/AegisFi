import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair, Networks, TransactionBuilder, Account, Operation, Asset, BASE_FEE, TimeoutInfinite } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { beat } from '../src/keeper.ts';
import { keeperFinding, pingHeartbeat, readHeartbeat, writeHeartbeat } from '../src/heartbeat.ts';
import { initialState, monitorStep, type Notification } from '../src/monitor-core.ts';
import { pagerDutyDedupKey, pagerDutyRequests, pagerDutySink, sinksFromEnv, telegramRequest, telegramSink, validTelegramChat, validTelegramToken, TELEGRAM_LIMIT } from '../src/notify.ts';
import { commandSigner, parseSignature, signerFromEnv, signWith, splitCommand } from '../src/signer.ts';
import { evaluateStatus } from '../src/status-checks.ts';
import { ADAPTER, NOW, snapshot } from './status-fixtures.ts';

/** The 64 signature bytes of a transaction's first decorated signature (4 hint + 4 length + 64). */
const sigOf = (t: { signatures: { toXDR(): Uint8Array }[] }): Buffer => Buffer.from(t.signatures[0]!.toXDR()).subarray(-64);

const note = (o: Partial<Notification> = {}): Notification => ({ kind: 'opened', severity: 'alert', code: 'NONE_STREAK', subject: 'USTRY', message: 'down', at: '2026-12-14T00:00:00.000Z', ledger: 6_000_000, ...o });

describe('signer', () => {
  const kp = Keypair.random();
  const asset = new Asset('ABC', Keypair.random().publicKey());
  const tx = () =>
    new TransactionBuilder(new Account(kp.publicKey(), '1'), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.changeTrust({ asset }))
      .setTimeout(TimeoutInfinite) // a fixed deadline: with setTimeout(30) two builds in different seconds hash differently
      .build();

  it('a Keypair signs through signWith exactly as tx.sign does', async () => {
    const a = tx();
    const b = tx();
    a.sign(kp);
    await signWith(b, [kp]);
    expect(sigOf(b).toString('hex')).toBe(sigOf(a).toString('hex'));
    expect(kp.verify(Buffer.from(b.hash()), sigOf(b))).toBe(true);
  });

  it('a command signer gets the hash on stdin and its signature is attached after it verifies', async () => {
    const seen: string[] = [];
    const s = commandSigner(kp.publicKey(), ['hsm', 'sign'], {
      run: async (argv, stdin) => {
        seen.push(argv.join(' '), stdin);
        return `${Buffer.from(kp.sign(Buffer.from(stdin.trim(), 'hex'))).toString('hex')}\n`;
      },
    });
    const t = tx();
    await signWith(t, [s]);
    expect(seen[0]).toBe('hsm sign');
    expect(seen[1]).toBe(`${Buffer.from(t.hash()).toString('hex')}\n`);
    expect(kp.verify(Buffer.from(t.hash()), sigOf(t))).toBe(true);
  });

  it('refuses a signature that does not verify, a malformed one and a bad key', async () => {
    const other = Keypair.random();
    const wrong = commandSigner(kp.publicKey(), ['x'], { run: async (_a, stdin) => Buffer.from(other.sign(Buffer.from(stdin.trim(), 'hex'))).toString('hex') });
    await expect(signWith(tx(), [wrong])).rejects.toThrow(/does not verify/);
    const junk = commandSigner(kp.publicKey(), ['x'], { run: async () => 'not a signature' });
    await expect(signWith(tx(), [junk])).rejects.toThrow(/neither 128 hex/);
    expect(() => commandSigner('GBAD', ['x'])).toThrow(/valid G/);
    expect(() => commandSigner(kp.publicKey(), [])).toThrow(/empty/);
  });

  it('parses hex and base64 signatures', () => {
    const sig = kp.sign(Buffer.from('a'));
    expect(Buffer.from(parseSignature(Buffer.from(sig).toString('hex')))).toEqual(Buffer.from(sig));
    expect(Buffer.from(parseSignature(`${Buffer.from(sig).toString('base64')}\n`))).toEqual(Buffer.from(sig));
  });

  it('splits a command line without a shell', () => {
    expect(splitCommand('hsm sign --slot 2')).toEqual(['hsm', 'sign', '--slot', '2']);
    expect(splitCommand(`python "my signer.py" --key 'a b'`)).toEqual(['python', 'my signer.py', '--key', 'a b']);
    expect(splitCommand('echo $HOME; rm -rf /')).toEqual(['echo', '$HOME;', 'rm', '-rf', '/']);
    expect(() => splitCommand('a "b')).toThrow(/unclosed/);
  });

  it('chooses the external key from the environment and never half-configures it', () => {
    expect(signerFromEnv({}, 'KEEPER')).toBeNull();
    expect(signerFromEnv({ KEEPER_SECRET: kp.secret() }, 'KEEPER')!.publicKey()).toBe(kp.publicKey());
    expect(signerFromEnv({ KEEPER_SIGNER_COMMAND: 'hsm sign', KEEPER_PUBLIC_KEY: kp.publicKey() }, 'KEEPER')!.publicKey()).toBe(kp.publicKey());
    expect(() => signerFromEnv({ KEEPER_SIGNER_COMMAND: 'hsm sign' }, 'KEEPER')).toThrow(/together/);
    expect(() => signerFromEnv({ KEEPER_PUBLIC_KEY: kp.publicKey(), KEEPER_SECRET: kp.secret() }, 'KEEPER')).toThrow(/together/);
    expect(() => signerFromEnv({ KEEPER_SECRET: 'nope' }, 'KEEPER')).toThrow(/valid S/);
  });
});

describe('heartbeat', () => {
  const at = new Date('2026-12-14T12:00:00Z');
  const beat = (agoSecs: number, ok = true) => ({ at: new Date(at.getTime() - agoSecs * 1000).toISOString(), round: 3, ok, pokes: 1, error: null });

  it('is quiet when fresh and ok, warns when the last round needed attention, alerts when old or missing', () => {
    expect(keeperFinding(beat(60), at, 1_800)).toBeNull();
    expect(keeperFinding(beat(60, false), at, 1_800)).toMatchObject({ code: 'KEEPER_SILENT', severity: 'warning' });
    expect(keeperFinding(beat(1_801), at, 1_800)).toMatchObject({ code: 'KEEPER_SILENT', severity: 'alert' });
    expect(keeperFinding(null, at, 1_800)).toMatchObject({ code: 'KEEPER_SILENT', severity: 'alert' });
  });

  it('round-trips through the file and ignores a damaged one', () => {
    const d = mkdtempSync(join(tmpdir(), 'hb-'));
    const f = join(d, 'sub', 'hb.json');
    expect(readHeartbeat(f)).toBeNull();
    writeHeartbeat(f, beat(0));
    expect(readHeartbeat(f)).toEqual(beat(0));
    writeFileSync(f, '{"at":"nope"}');
    expect(readHeartbeat(f)).toBeNull();
    writeFileSync(f, 'not json');
    expect(readHeartbeat(f)).toBeNull();
    expect(readFileSync(f, 'utf8')).toBe('not json');
  });

  it('pings the URL, /fail on a failed round, and never throws', async () => {
    const calls: string[] = [];
    const ok = (async (u: string) => (calls.push(u), { ok: true })) as unknown as typeof fetch;
    expect(await pingHeartbeat('https://hc.example/abc/', true, ok)).toBe(true);
    expect(await pingHeartbeat('https://hc.example/abc/', false, ok)).toBe(true);
    expect(calls).toEqual(['https://hc.example/abc/', 'https://hc.example/abc/fail']);
    const down = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect(await pingHeartbeat('https://hc.example/abc', true, down)).toBe(false);
  });

  it('the monitor opens KEEPER_SILENT, repeats nothing, and resolves it when the keeper is back', () => {
    const s = snapshot();
    const run = (state: ReturnType<typeof initialState>, keeper: ReturnType<typeof keeperFinding> | undefined, secs: number) => {
      const now = new Date((NOW + secs) * 1000);
      return monitorStep(state, { report: evaluateStatus(s, undefined, now), snapshot: s, events: [], eventLedger: s.ledger.sequence, readError: null, keeper, now });
    };
    const silent = keeperFinding(null, new Date(NOW * 1000), 1_800);
    const a = run(initialState(ADAPTER, 'CPOOL'), silent, 0);
    expect(a.notifications.map((n) => `${n.kind}:${n.code}`)).toContain('opened:KEEPER_SILENT');
    expect(run(a.state, silent, 60).notifications.map((n) => n.code)).not.toContain('KEEPER_SILENT');
    expect(run(a.state, null, 120).notifications.map((n) => `${n.kind}:${n.code}`)).toContain('resolved:KEEPER_SILENT');
    // Not watching a keeper at all: no finding.
    expect(run(initialState(ADAPTER, 'CPOOL'), undefined, 0).notifications.map((n) => n.code)).not.toContain('KEEPER_SILENT');
  });
});

describe('notification sinks', () => {
  const token = `${'1'.repeat(9)}:${'A'.repeat(35)}`; // built at run time so no token-shaped literal sits in the repo
  const key = 'a'.repeat(32);

  it('builds a Telegram message and cuts a long one', () => {
    const r = telegramRequest(token, '-1001234567890', [note()]);
    expect(r.url).toBe(`https://api.telegram.org/bot${token}/sendMessage`);
    const b = JSON.parse(r.body);
    expect(b.chat_id).toBe('-1001234567890');
    expect(b.text).toContain('NONE_STREAK');
    const long = JSON.parse(telegramRequest(token, '1234', Array.from({ length: 300 }, () => note({ message: 'x'.repeat(60) }))).body).text as string;
    expect(long.length).toBeLessThan(TELEGRAM_LIMIT + 100);
    expect(long).toContain('see the log');
  });

  it('pages only alerts, resolves on resolved, with one dedup key per finding', () => {
    const reqs = pagerDutyRequests(key, [note(), note({ severity: 'warning', code: 'NEAR_CAP' }), note({ kind: 'resolved', severity: 'info' }), note({ kind: 'reminder' })]).map((r) => JSON.parse(r.body));
    expect(reqs.map((r) => r.event_action)).toEqual(['trigger', 'resolve', 'trigger']);
    expect(reqs[0].dedup_key).toBe(pagerDutyDedupKey(note()));
    expect(reqs[1].dedup_key).toBe(reqs[0].dedup_key);
    expect(reqs[0].payload).toMatchObject({ severity: 'critical', source: 'aegisfi-monitor' });
    expect(reqs[0].routing_key).toBe(key);
  });

  it('validates what the environment configures and rejects half of a pair', () => {
    expect(validTelegramToken(token)).toBe(true);
    expect(validTelegramToken('abc')).toBe(false);
    expect(validTelegramChat('-1001234567890')).toBe(true);
    expect(validTelegramChat('@aegisfi_ops')).toBe(true);
    expect(validTelegramChat('hello world')).toBe(false);
    expect(sinksFromEnv({})).toEqual([]);
    expect(sinksFromEnv({ AEGIS_MONITOR_TELEGRAM_TOKEN: token, AEGIS_MONITOR_TELEGRAM_CHAT: '12345', AEGIS_MONITOR_PAGERDUTY_KEY: key }).map((s) => s.name)).toEqual(['telegram', 'pagerduty']);
    expect(() => sinksFromEnv({ AEGIS_MONITOR_TELEGRAM_TOKEN: token })).toThrow(/both be set/);
    expect(() => sinksFromEnv({ AEGIS_MONITOR_PAGERDUTY_KEY: 'short' })).toThrow(/32-character/);
  });

  it('retries once, then fails without leaking the bot token', async () => {
    let n = 0;
    const flaky = (async () => (++n === 1 ? { ok: false, status: 502 } : { ok: true })) as unknown as typeof fetch;
    await telegramSink(token, '12345').send([note()], flaky);
    expect(n).toBe(2);
    const boom = (async () => { throw new Error(`fetch failed for https://api.telegram.org/bot${token}/sendMessage`); }) as unknown as typeof fetch;
    const err = await telegramSink(token, '12345').send([note()], boom).catch((e: Error) => e);
    expect((err as Error).message).not.toContain(token);
    const sent: string[] = [];
    const rec = (async (_u: string, i: { body: string }) => (sent.push(i.body), { ok: true })) as unknown as typeof fetch;
    await pagerDutySink(key).send([note(), note({ severity: 'info', kind: 'change' })], rec);
    expect(sent).toHaveLength(1);
  });
});

describe('keeper beat', () => {
  it('writes an ok beat with the pokes, and a failed beat with the error when the round throws', async () => {
    const d = mkdtempSync(join(tmpdir(), 'kb-'));
    const f = join(d, 'hb.json');
    const a = await beat(f, null, 1, async () => ({ ok: true, pokes: 2 }));
    expect(a).toEqual({ ok: true, error: null, timedOut: false });
    expect(readHeartbeat(f)).toMatchObject({ round: 1, ok: true, pokes: 2, error: null });
    const b = await beat(f, null, 2, async () => { throw new Error('rpc down'); });
    expect(b.ok).toBe(false);
    expect(b.error).toContain('rpc down');
    expect(readHeartbeat(f)).toMatchObject({ round: 2, ok: false, pokes: 0 });
    expect((await beat(null, null, 3, async () => ({ ok: false, pokes: 0 }))).ok).toBe(false);
  });

  it('a hung round times out (watchdog) and is a failed, timed-out beat', async () => {
    const d = mkdtempSync(join(tmpdir(), 'kb-'));
    const f = join(d, 'hb.json');
    const r = await beat(f, null, 4, () => new Promise(() => {}), 20);
    expect(r).toMatchObject({ ok: false, timedOut: true });
    expect(r.error).toContain('did not finish');
    expect(readHeartbeat(f)).toMatchObject({ round: 4, ok: false });
  });
});

describe('doctor', () => {
  it('compares versions numerically', async () => {
    const { compareVersions, versionCheck } = await import('../src/doctor.ts');
    expect(compareVersions('1.100.1', '1.99.9')).toBe(1);
    expect(compareVersions('v24.20.0', '24')).toBe(1);
    expect(compareVersions('30.0.1', '30.0.1 (abc)')).toBe(0);
    expect(versionCheck('node', '24.1.0', '24', 'min').level).toBe('ok');
    expect(versionCheck('node', '22.0.0', '24', 'min').level).toBe('fail');
    expect(versionCheck('rust', '1.100.0', '1.100.1', 'exact').level).toBe('fail');
    expect(versionCheck('stellar-cli', null, '30.0.1', 'exact').level).toBe('fail');
  });

  it('classifies .env keys without ever returning a secret', async () => {
    const { envChecks } = await import('../src/doctor.ts');
    const good = Keypair.random().secret();
    const checks = envChecks({ STELLAR_NETWORK: 'testnet', NETWORK_PASSPHRASE: Networks.TESTNET, RPC_URL: 'https://x', FRIENDBOT_URL: 'https://y', ADMIN_SECRET: good, GUARDIAN_SECRET: 'garbage-key', KEEPER_SECRET: '' });
    const by = (n: string) => checks.find((c) => c.name === n)!;
    expect(by('ADMIN_SECRET').level).toBe('ok');
    expect(by('GUARDIAN_SECRET').level).toBe('fail');
    expect(by('KEEPER_SECRET').level).toBe('warn');
    expect(JSON.stringify(checks)).not.toContain(good);
    expect(JSON.stringify(checks)).not.toContain('garbage-key');
    expect(envChecks({ STELLAR_NETWORK: 'mainnet' }).some((c) => c.name === 'STELLAR_NETWORK' && c.level === 'fail')).toBe(true);
  });

  it('judges balances and wasm hashes', async () => {
    const { balanceCheck, wasmChecks } = await import('../src/doctor.ts');
    expect(balanceCheck('admin', 500, 10).level).toBe('ok');
    expect(balanceCheck('admin', 3, 10).level).toBe('fail');
    expect(balanceCheck('admin', null, 10).level).toBe('warn');
    const m = { wasm: { aegis_adapter: 'a'.repeat(64), pool_guard: 'b'.repeat(64), mock_oracle: 'c'.repeat(64) } } as never;
    const levels = wasmChecks({ aegis_adapter: 'a'.repeat(64), pool_guard: 'x'.repeat(64), mock_oracle: null }, m).map((c) => c.level);
    expect(levels).toEqual(['ok', 'fail', 'fail']);
  });
});
