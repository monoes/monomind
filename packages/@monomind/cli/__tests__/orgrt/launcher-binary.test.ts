// `codex` and `agy` on a mise machine are launcher scripts: `mise use -g <tool>` (writes
// ~/.config/mise/config.toml) then `exec mise x <tool> -- <exe>`. A role sandboxed with a
// read-only HOME dies before the model starts ("mise ERROR Read-only file system"), and
// `agent test` misses it because it runs outside the sandbox (reputation-panel, 2026-10-17).
// The runners run the real binary the launcher would have exec'd.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { realBinary } from '../../src/orgrt/launcher-binary.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'launcher-'));
  mkdirSync(join(dir, 'bin'));
  mkdirSync(join(dir, 'real'));
});

const exe = (path: string, body: string): string => {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
};
const launcher = (tool: string, name = tool): string =>
  `#!/bin/bash\nexport MISE_MINIMUM_RELEASE_AGE=0\nmise use -g --quiet "${tool}" || exit 1\nexec mise x "${tool}" -- "${name}" "$@"\n`;
const fakeMise = (answer: string): string =>
  exe(join(dir, 'bin', 'mise'), `#!/bin/sh\n[ "$1" = which ] && { echo "${answer}"; exit 0; }\nexit 1\n`);
const env = (): NodeJS.ProcessEnv => ({ PATH: join(dir, 'bin') });
const posix = { platform: 'linux', arch: 'x64' };

describe('realBinary', () => {
  it('returns the real binary behind a mise launcher found on PATH', () => {
    exe(join(dir, 'bin', 'codex'), launcher('codex'));
    const real = exe(join(dir, 'real', 'codex'), '#!/bin/sh\nexit 0\n');
    fakeMise(real);
    expect(realBinary('codex', env(), posix)).toBe(real);
  });

  it('resolves a launcher given by explicit path, using the tool name the launcher names', () => {
    const l = exe(join(dir, 'bin', 'agy'), launcher('antigravity-cli', 'agy'));
    const real = exe(join(dir, 'real', 'agy'), '#!/bin/sh\nexit 0\n');
    fakeMise(real);
    expect(realBinary(l, env(), posix)).toBe(real);
  });

  it('leaves a binary that is not a launcher alone', () => {
    exe(join(dir, 'bin', 'codex'), '#!/bin/sh\necho hi\n');
    fakeMise(join(dir, 'real', 'never'));
    expect(realBinary('codex', env(), posix)).toBe('codex');
  });

  it('keeps the launcher when mise is missing, fails, or names a file that is not executable', () => {
    exe(join(dir, 'bin', 'codex'), launcher('codex'));
    expect(realBinary('codex', env(), posix)).toBe('codex'); // no mise on PATH
    fakeMise(join(dir, 'real', 'absent'));
    expect(realBinary('codex', env(), posix)).toBe('codex'); // mise names a missing file
    exe(join(dir, 'bin', 'mise'), '#!/bin/sh\nexit 1\n');
    expect(realBinary('codex', env(), posix)).toBe('codex'); // mise which fails
  });

  it('returns the name unchanged when it is not on PATH at all', () => {
    expect(realBinary('codex', env(), posix)).toBe('codex');
  });

  describe('win32 npm shims', () => {
    const win = { platform: 'win32', arch: 'x64' };
    const triple = 'x86_64-pc-windows-msvc';
    const touch = (...parts: string[]): string => {
      const p = join(dir, ...parts);
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(p, '');
      return p;
    };

    it('prefers a real codex.exe on PATH', () => {
      const exePath = touch('bin', 'codex.exe');
      touch('bin', 'codex.cmd');
      expect(realBinary('codex', env(), win)).toBe(exePath);
    });

    it('traces the codex.cmd npm shim to the native exe inside the package', () => {
      touch('bin', 'codex.cmd');
      const native = touch('bin', 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', triple, 'bin', 'codex.exe');
      expect(realBinary('codex', env(), win)).toBe(native);
    });

    it('finds a hoisted platform package and picks the arm64 target by arch', () => {
      touch('bin', 'codex.cmd');
      const native = touch('bin', 'node_modules', '@openai', 'codex-win32-arm64', 'vendor', 'aarch64-pc-windows-msvc', 'bin', 'codex.exe');
      expect(realBinary('codex', env(), { platform: 'win32', arch: 'arm64' })).toBe(native);
    });

    it('keeps the bare name when the shim has no native binary, or nothing is on PATH', () => {
      touch('bin', 'codex.cmd');
      expect(realBinary('codex', env(), win)).toBe('codex');
      expect(realBinary('codex', { PATH: join(dir, 'nowhere') }, win)).toBe('codex');
    });

    it('leaves explicit paths and names with an extension alone, and reads Path too', () => {
      expect(realBinary('C:\\tools\\codex.exe', env(), win)).toBe('C:\\tools\\codex.exe');
      expect(realBinary('codex.cmd', env(), win)).toBe('codex.cmd');
      const exePath = touch('bin', 'kimi.exe');
      expect(realBinary('kimi', { Path: join(dir, 'bin') }, win)).toBe(exePath);
    });

    it('does not apply to other platforms', () => {
      touch('bin', 'codex.exe');
      expect(realBinary('codex', env(), { platform: 'linux', arch: 'x64' })).toBe('codex');
    });
  });
});
