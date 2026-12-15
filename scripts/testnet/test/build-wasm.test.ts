import { describe, expect, it } from 'vitest';
import { CANONICAL_HOST, hostOf, wrapperPlan } from '../../build/build-wasm.ts';

describe('wasm build host', () => {
  it('reads the host line of rustc -vV', () => {
    expect(hostOf('rustc 1.100.1\nbinary: rustc\nhost: x86_64-unknown-linux-gnu\nrelease: 1.100.1\n')).toBe('x86_64-unknown-linux-gnu');
    expect(hostOf('host: x86_64-pc-windows-gnu\r\nrelease: 1\r\n')).toBe(CANONICAL_HOST);
    expect(hostOf('no host here')).toBeUndefined();
  });

  it('pins the host everywhere but on the canonical one, and warns where it cannot', () => {
    expect(wrapperPlan(CANONICAL_HOST, 'win32')).toBe('none');
    expect(wrapperPlan('x86_64-unknown-linux-gnu', 'linux')).toBe('pin');
    expect(wrapperPlan('aarch64-apple-darwin', 'darwin')).toBe('pin');
    expect(wrapperPlan('x86_64-pc-windows-msvc', 'win32')).toBe('unsupported');
  });
});
