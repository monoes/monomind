// packages/@monomind/cli/__tests__/orgrt/authority-mask-host-ipc-sdk.test.ts
/**
 * The SDK sandbox denies the sockets of other programs that the Linux
 * authority mask hides (host-ipc-mask.ts). Temp dirs only.
 */
import { mkdirSync, realpathSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { GitGuard } from '../../src/orgrt/git-guard.js';
import { buildClaudeRestrictions } from '../../src/orgrt/role-sandbox.js';

const scratch = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const uid = process.getuid?.() ?? 0;

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function serve(path: string): Promise<string> {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const server = createServer((c) => c.end());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  servers.push(server);
  return path;
}

function world() {
  const shared = scratch('hips-s-');
  const tmp = scratch('hips-t-');
  const env = { TMPDIR: tmp, TMUX_TMPDIR: shared } as NodeJS.ProcessEnv;
  return { home: scratch('hips-h-'), root: scratch('hips-r-'), shared, tmp, env };
}
type World = ReturnType<typeof world>;

describe('SDK sandbox: the same sockets', () => {
  const denyRead = (w: World, cwd = w.root) => {
    const guard = { level: 'commit', dir: join(w.root, 'guard'), env: {}, protectedGitDirs: [] };
    const r = buildClaudeRestrictions(
      guard as unknown as GitGuard,
      undefined,
      { cwd, home: w.home, tmp: w.tmp, env: w.env, platform: 'linux' },
      true,
    );
    return (r.sandbox as { filesystem: { denyRead: string[] } }).filesystem.denyRead;
  };

  it('denies a multiplexer dir and a home socket, once each', async () => {
    const w = world();
    await serve(join(w.shared, `tmux-${uid}`, 'default'));
    const docker = await serve(join(w.home, '.docker', 'run', 'docker.sock'));
    await serve(join(w.home, '.ssh', 'cm-host'));
    const denied = denyRead(w);
    expect(denied).toContain(join(w.shared, `tmux-${uid}`));
    expect(denied).not.toContain(join(w.shared, `tmux-${uid}`, 'default'));
    expect(denied).toContain(docker);
    // ~/.ssh is denied whole already: nothing is mounted inside it
    expect(denied).not.toContain(join(w.home, '.ssh', 'cm-host'));
  });

  it('never denies a directory that holds a work root', () => {
    const w = world();
    const cwd = join(w.shared, `cc-daemon-${uid}`, 'work');
    mkdirSync(cwd, { recursive: true });
    expect(denyRead(w, cwd)).not.toContain(join(w.shared, `cc-daemon-${uid}`));
  });
});
