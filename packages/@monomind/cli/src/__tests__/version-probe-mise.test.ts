/**
 * `agent scan` on mise launchers: a shim whose real path is the `mise` binary
 * has no package.json and no installs/<tool>/<version>/ path, so the version
 * used to come from `<shim> --version` in a scratch HOME — where mise cannot
 * find its installs and hangs until the 5s timeout. The version now comes
 * from `mise which <tool>`, and the exec probe settles on its timeout even
 * when a grandchild keeps stdout open.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { detectVersion, execVersion } from '../orgrt/version-probe.js';

const root = mkdtempSync(join(tmpdir(), 'monomind-probe-p1-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function script(path: string, lines: string[]): void {
  writeFileSync(path, `#!/bin/sh\n${lines.join('\n')}\n`);
  chmodSync(path, 0o755);
}

describe('version probe on mise launchers', () => {
  it('reads the version from `mise which` and never runs the shim', async () => {
    const install = join(root, 'installs', 'claude', '9.9.9');
    mkdirSync(install, { recursive: true });
    script(join(install, 'claude'), ['echo "claude 1.0.0"']);
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const ran = join(root, 'ran-version');
    script(join(bin, 'mise'), [
      `if [ "$1" = which ] && [ "$2" = claude ]; then echo "${join(install, 'claude')}"; exit 0; fi`,
      `echo "$@" > "${ran}"`,
      'exit 1',
    ]);
    const shim = join(root, 'shims');
    mkdirSync(shim);
    symlinkSync(join(bin, 'mise'), join(shim, 'claude'));

    const got = await detectVersion('claude', join(shim, 'claude'), {});
    expect(got).toEqual({ version: '9.9.9', source: 'install-path' });
    expect(existsSync(ran)).toBe(false);
  });

  // Each fake backgrounds a `sleep 30` that inherits stdout, so the pipe stays
  // open after the probe's own child is done or killed.
  async function probeWithSleeper(name: string, tail: string[], timeoutMs: number) {
    const pidFile = join(root, `${name}.pid`);
    const bin = join(root, name);
    script(bin, [`sleep 30 & echo $! > "${pidFile}"`, ...tail]);
    const start = Date.now();
    try {
      const out = await execVersion(bin, timeoutMs);
      return { out, ms: Date.now() - start };
    } finally {
      try {
        process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
      } catch {
        // already gone: the probe killed its process group
      }
    }
  }

  it('settles on the timeout when the child and a grandchild hang', async () => {
    const { out, ms } = await probeWithSleeper('wedged', ['wait'], 200);
    expect(out).toBeNull();
    expect(ms).toBeLessThan(1500);
  });

  it('settles when the child exits while a grandchild holds stdout', async () => {
    const { out, ms } = await probeWithSleeper('wrapper', ['echo "wrapper 1.2.3"'], 5000);
    expect(out).toBe('wrapper 1.2.3');
    expect(ms).toBeLessThan(1500);
  });
});
