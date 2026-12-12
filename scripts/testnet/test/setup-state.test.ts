import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bindState, readState, writeState } from '../src/setup-state.ts';

const binding = { mockOracle: 'CMOCK', adapter: 'CADAPTER', adapterAdmin: 'GMULTI' };

describe('setup state', () => {
  it('round-trips and starts empty when fresh or missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aegis-state-'));
    const path = join(dir, 'deployments', 'state.json');
    expect(readState(path, false)).toEqual({});
    writeState(path, { step1: true, pool: 'CPOOL' });
    expect(readState(path, false)).toEqual({ step1: true, pool: 'CPOOL' });
    expect(readState(path, true)).toEqual({});
  });

  it('rejects malformed state files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aegis-state-'));
    const path = join(dir, 's.json');
    writeFileSync(path, '[1]');
    expect(() => readState(path, false)).toThrow(/not a JSON object/);
    writeFileSync(path, '{"step1": 1}');
    expect(() => readState(path, false)).toThrow(/not a string or boolean/);
    writeFileSync(path, '{"step1": tr');
    expect(() => readState(path, false)).toThrow(/not valid JSON.*--fresh/);
  });

  it('binds a new state and accepts the same contracts later', () => {
    const state = {};
    bindState(state, binding);
    expect(state).toEqual({ boundMockOracle: 'CMOCK', boundAdapter: 'CADAPTER', boundAdapterAdmin: 'GMULTI' });
    expect(() => bindState(state, binding)).not.toThrow();
  });

  it('refuses progress made with another adapter, mock or admin', () => {
    const state = { step4: true };
    expect(() => bindState(state, binding)).toThrow(/other Phase 2 contracts.*--fresh/);
    const bound = {};
    bindState(bound, binding);
    expect(() => bindState(bound, { ...binding, adapter: 'COTHER' })).toThrow(/adapter: state CADAPTER, .env COTHER/);
    expect(() => bindState(bound, { ...binding, adapterAdmin: 'GOTHER' })).toThrow(/adapterAdmin/);
  });
});
