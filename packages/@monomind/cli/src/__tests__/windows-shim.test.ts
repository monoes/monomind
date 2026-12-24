import { describe, expect, it } from 'vitest';
import { resolveWindowsShim } from '../orgrt/windows-shim.js';

const dir = 'C:\\npm';
const shim = (target: string) =>
  `@ECHO off\r\nSET dp0=%~dp0\r\n"%_prog%"  "%dp0%\\${target}" %*\r\n`;
const world = (files: Record<string, string>, present: string[]) => ({
  read: (p: string) => {
    if (!(p in files)) throw new Error('ENOENT');
    return files[p];
  },
  exists: (p: string) => present.some((x) => p.replace(/\\/g, '/').endsWith(x)),
});

describe('resolveWindowsShim', () => {
  it('leaves non-shim commands alone', () => {
    expect(resolveWindowsShim('C:\\x\\codex.exe', ['a'], 'codex')).toEqual({
      command: 'C:\\x\\codex.exe',
      args: ['a'],
    });
  });

  it('runs a native exe the shim names directly', () => {
    const w = world({ [`${dir}\\foo.cmd`]: shim('node_modules\\foo\\bin\\foo.exe') }, [
      'bin/foo.exe',
    ]);
    const r = resolveWindowsShim(
      `${dir}\\foo.cmd`,
      ['-p', 'x y&z'],
      'foo',
      'node',
      w.exists,
      w.read,
    );
    expect(r.command.replace(/\\/g, '/')).toMatch(/node_modules\/foo\/bin\/foo\.exe$/);
    expect(r.args).toEqual(['-p', 'x y&z']);
  });

  it('runs a node script through node, no shell', () => {
    const w = world({ [`${dir}\\foo.cmd`]: shim('node_modules\\foo\\cli.js') }, ['foo/cli.js']);
    const r = resolveWindowsShim(`${dir}\\foo.cmd`, ['hi'], 'foo', 'NODE', w.exists, w.read);
    expect(r.command).toBe('NODE');
    expect(r.args[0].replace(/\\/g, '/')).toMatch(/node_modules\/foo\/cli\.js$/);
    expect(r.args.slice(1)).toEqual(['hi']);
  });

  it('fails with a clear error when the target is missing', () => {
    const w = world({ [`${dir}\\foo.cmd`]: shim('node_modules\\foo\\cli.js') }, []);
    expect(() =>
      resolveWindowsShim(`${dir}\\foo.cmd`, [], 'foo', 'node', w.exists, w.read),
    ).toThrow(/foo: cannot run the Windows shim .*never runs \.cmd\/\.bat through a shell/s);
  });

  it('fails when the shim is unreadable or points outside its folder', () => {
    const w = world({ [`${dir}\\bad.cmd`]: shim('..\\evil.js') }, ['evil.js']);
    expect(() =>
      resolveWindowsShim(`${dir}\\bad.cmd`, [], 'bad', 'node', w.exists, w.read),
    ).toThrow(/cannot run/);
    expect(() =>
      resolveWindowsShim(`${dir}\\gone.cmd`, [], 'gone', 'node', w.exists, w.read),
    ).toThrow(/unreadable/);
  });
});
