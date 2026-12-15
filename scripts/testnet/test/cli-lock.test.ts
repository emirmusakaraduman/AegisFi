import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import { ensureKey, loadEnv } from '../src/cli.ts';
import { EnvFile } from '../src/env-file.ts';
import { writeHeartbeat } from '../src/heartbeat.ts';
import { acquireLock } from '../src/lock.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'aegis-cli-'));

describe('loadEnv', () => {
  it('names the fix when .env is missing, instead of a raw ENOENT', () => {
    expect(() => loadEnv(dir())).toThrow(/cp \.env\.example \.env/);
    expect(() => new EnvFile(join(dir(), '.env')).read()).toThrow(/cp \.env\.example \.env/);
  });
  it('loads an existing .env', () => {
    const d = dir();
    writeFileSync(join(d, '.env'), 'A=1\n');
    expect(loadEnv(d).read()).toEqual({ A: '1' });
  });
});

describe('ensureKey', () => {
  it('generates and saves an empty key, reuses a valid one, rejects a malformed one', () => {
    const d = dir();
    const kp = Keypair.random();
    writeFileSync(join(d, '.env'), `EMPTY=\nGOOD=${kp.secret()}\nBAD=nope\n`);
    const env = loadEnv(d);
    const made = ensureKey(env, 'EMPTY');
    expect(made.created).toBe(true);
    expect(env.read()['EMPTY']).toBe(made.key.secret());
    expect(ensureKey(env, 'EMPTY').created).toBe(false);
    expect(ensureKey(env, 'GOOD').key.publicKey()).toBe(kp.publicKey());
    expect(() => ensureKey(env, 'BAD')).toThrow(/BAD is not a valid S/);
  });
  it('lets the process environment win when asked', () => {
    const d = dir();
    const a = Keypair.random();
    const b = Keypair.random();
    writeFileSync(join(d, '.env'), `K=${a.secret()}\n`);
    vi.stubEnv('K', b.secret());
    try {
      expect(ensureKey(loadEnv(d), 'K', { preferProcessEnv: true }).key.publicKey()).toBe(b.publicKey());
      expect(ensureKey(loadEnv(d), 'K').key.publicKey()).toBe(a.publicKey());
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('keeper lock', () => {
  it('refuses a second keeper while the first is alive, and frees the file on release', () => {
    const f = join(dir(), 'k.lock');
    const release = acquireLock(f, { pid: 111, host: 'h', isAlive: () => true });
    expect(() => acquireLock(f, { pid: 222, host: 'h', isAlive: () => true })).toThrow(/another keeper is running \(pid 111/);
    release();
    release();
    expect(existsSync(f)).toBe(false);
    acquireLock(f, { pid: 222, host: 'h', isAlive: () => true })();
  });
  it('takes over a stale lock (dead owner) and a torn lock file', () => {
    const f = join(dir(), 'k.lock');
    acquireLock(f, { pid: 111, host: 'h', isAlive: () => true });
    const release = acquireLock(f, { pid: 222, host: 'h', isAlive: () => false });
    release();
    writeFileSync(f, '{torn');
    acquireLock(f, { pid: 333, host: 'h', isAlive: () => true })();
  });
  it('does not guess about a lock from another host', () => {
    const f = join(dir(), 'k.lock');
    acquireLock(f, { pid: 1, host: 'other', isAlive: () => false });
    expect(() => acquireLock(f, { pid: 2, host: 'h', isAlive: () => false })).toThrow(/host other/);
  });
  it('a release does not remove a lock that now belongs to someone else', () => {
    const f = join(dir(), 'k.lock');
    const release = acquireLock(f, { pid: 111, host: 'h' });
    writeFileSync(f, JSON.stringify({ pid: 999, host: 'h', startedAt: '' }));
    release();
    expect(existsSync(f)).toBe(true);
  });
});

describe('heartbeat temp file', () => {
  it('leaves no temp file behind and uses a unique name per write', () => {
    const d = dir();
    const f = join(d, 'hb.json');
    const hb = { at: new Date().toISOString(), round: 1, ok: true, pokes: 0, error: null };
    for (let i = 0; i < 5; i++) writeHeartbeat(f, hb);
    expect(readdirSync(d)).toEqual(['hb.json']);
  });
});
