/** localStorage is untrusted: corrupt, truncated, hand-edited or old-format values fall back to defaults and are cleared. */
import { describe, expect, it } from 'vitest';
import { PROGRESS_SCHEMA, parseProgress, type Progress } from '../lib/setup-progress.ts';
import { loadVersioned, saveVersioned, type StoreSchema } from '../lib/storage.ts';
import { DEFAULT_STATE, STORAGE_KEY, loadSaved, save } from '../lib/workbench-state.ts';

const memory = (init: Record<string, string> = {}) => {
  const m = new Map(Object.entries(init));
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};

const POOL = `C${'A'.repeat(55)}`;
const HASH = 'ab'.repeat(32);
const good: Progress = { pool: POOL, steps: { deploy: { status: 'done', hash: HASH, detail: 'ok' }, 'queue-usdc': { status: 'running' } } };

describe('loadVersioned', () => {
  const num: StoreSchema<number> = { version: 2, parse: (d) => (typeof d === 'number' ? d : null), migrate: (o) => (typeof o === 'number' ? o : null) };
  it('round-trips through the envelope', () => {
    const s = memory();
    saveVersioned(s, 'k', num, 7);
    expect(JSON.parse(s.m.get('k')!)).toEqual({ v: 2, data: 7 });
    expect(loadVersioned(s, 'k', num)).toBe(7);
  });
  it('reads an older bare value through migrate, then returns null for junk and clears the key', () => {
    expect(loadVersioned(memory({ k: '5' }), 'k', num)).toBe(5);
    for (const raw of ['{not json', '"str"', '{"v":2,"data":"x"}', '{"v":1,"data":5}', '{"v":99,"data":5}', 'null', '[1]', '']) {
      const s = memory({ k: raw });
      expect(loadVersioned(s, 'k', num), raw).toBeNull();
      expect(s.m.has('k'), `${raw} is cleared`).toBe(false);
    }
  });
  it('never throws on a blocked storage', () => {
    const blocked = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    expect(loadVersioned(blocked, 'k', num)).toBeNull();
    expect(() => saveVersioned(blocked, 'k', num, 1)).not.toThrow();
  });
  it('survives a schema that throws', () => {
    const boom: StoreSchema<number> = { version: 1, parse: () => { throw new Error('x'); } };
    const s = memory({ k: '{"v":1,"data":1}' });
    expect(loadVersioned(s, 'k', boom)).toBeNull();
    expect(s.m.has('k')).toBe(false);
  });
});

describe('the deploy screen progress', () => {
  it('accepts a well-formed progress and a pre-envelope one', () => {
    expect(parseProgress(good)).toEqual(good);
    const s = memory({ k: JSON.stringify(good) });
    expect(loadVersioned(s, 'k', PROGRESS_SCHEMA)).toEqual(good);
    saveVersioned(s, 'k', PROGRESS_SCHEMA, good);
    expect(loadVersioned(s, 'k', PROGRESS_SCHEMA)).toEqual(good);
  });
  const bad: [string, unknown][] = [
    ['a string', 'x'],
    ['an array', []],
    ['no steps', { pool: null }],
    ['steps is an array', { pool: null, steps: [] }],
    ['a pool that is not a contract', { pool: 'nope', steps: {} }],
    ['an unknown status', { pool: null, steps: { deploy: { status: 'weird' } } }],
    ['a step that is not an object', { pool: null, steps: { deploy: 'done' } }],
    ['a hash that is not a tx hash', { pool: null, steps: { deploy: { status: 'done', hash: '<script>' } } }],
    ['a detail that is not text', { pool: null, steps: { deploy: { status: 'error', detail: { a: 1 } } } }],
  ];
  for (const [name, value] of bad) {
    it(`rejects ${name} and clears it`, () => {
      expect(parseProgress(value)).toBeNull();
      const s = memory({ k: JSON.stringify(value) });
      expect(loadVersioned(s, 'k', PROGRESS_SCHEMA)).toBeNull();
      expect(s.m.has('k')).toBe(false);
    });
  }
  it('drops unknown steps and keeps the rest, and caps a huge detail', () => {
    const p = parseProgress({ pool: null, steps: { deploy: { status: 'done', detail: 'x'.repeat(10_000) }, hacked: { status: 'done' } } })!;
    expect(Object.keys(p.steps)).toEqual(['deploy']);
    expect(p.steps.deploy!.detail!.length).toBe(2_000);
  });
});

describe('the workbench state in storage', () => {
  it('saves enveloped and loads back', () => {
    const s = memory();
    save(s, { ...DEFAULT_STATE, step: 1 });
    expect(JSON.parse(s.m.get(STORAGE_KEY)!).v).toBe(2);
    expect(loadSaved(s)).toMatchObject({ step: 1 });
  });
  it('still reads the bare state a v1 release stored', () => {
    const s = memory({ [STORAGE_KEY]: JSON.stringify({ ...DEFAULT_STATE, step: 2, asset: 'USTRY:GABC' }) });
    expect(loadSaved(s)).toMatchObject({ step: 2, asset: 'USTRY:GABC' });
  });
  it('corrupt or hostile payloads give null and are cleared', () => {
    for (const raw of ['{broken', '[]', '"x"', '{"v":2,"data":null}', '{"v":3,"data":{}}', '{"v":2,"data":{"edits":"not an object","step":{"a":1}}}']) {
      const s = memory({ [STORAGE_KEY]: raw });
      const r = loadSaved(s);
      // Either unusable (null, cleared) or normalised to a valid state: never a crash, never raw junk.
      if (r === null) expect(s.m.has(STORAGE_KEY), raw).toBe(false);
      else expect(r.step).toBeGreaterThanOrEqual(0);
    }
  });
});
