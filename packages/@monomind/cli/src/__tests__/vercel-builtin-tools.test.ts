/**
 * The vercel runtime's built-in tools (vercel-builtin-tools.ts), handler by
 * handler: Edit and Read semantics, size limits, and Bash's output, exit
 * code, environment, timeout and authority mask.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildBuiltinTools } from '../orgrt/vercel-builtin-tools.js';
import { seatbeltNests } from './seatbelt-probe.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vercel-tools-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('built-in tool handlers', () => {
  const tools = (o: Partial<Parameters<typeof buildBuiltinTools>[0]> = {}) =>
    Object.fromEntries(
      buildBuiltinTools({ cwd: dir, env: {}, hideEnv: [], ...o }).map((t) => [t.name, t]),
    );

  it('Edit replaces a unique match, refuses an ambiguous one, honours replace_all', async () => {
    writeFileSync(join(dir, 'f.txt'), 'a b a');
    const t = tools();
    await expect(
      t.Edit.handler({ file_path: 'f.txt', old_string: 'a', new_string: 'z' }),
    ).rejects.toThrow(/2 times/);
    await t.Edit.handler({ file_path: 'f.txt', old_string: 'b', new_string: 'y' });
    await t.Edit.handler({
      file_path: 'f.txt',
      old_string: 'a',
      new_string: 'z',
      replace_all: true,
    });
    expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe('z y z');
    await expect(
      t.Edit.handler({ file_path: 'f.txt', old_string: 'q', new_string: 'r' }),
    ).rejects.toThrow(/not found/);
  });

  it('Read numbers lines and pages with offset and limit', async () => {
    writeFileSync(join(dir, 'r.txt'), 'l1\nl2\nl3\nl4');
    const { text } = await tools().Read.handler({ file_path: 'r.txt', offset: 2, limit: 2 });
    expect(text).toMatch(/^\s+2\tl2\n\s+3\tl3\n\[1 more lines; read on with offset 4\]$/);
  });

  // reason: the vercel runtime offers no Bash on Windows (see 'offers no Bash on Windows').
  it.skipIf(process.platform === 'win32')(
    'Bash reports output and exit code, without provider keys',
    async () => {
      const t = tools({
        env: { KEEP: 'yes', OPENAI_API_KEY: 'sk-x', ANTHROPIC_AUTH_TOKEN: 't' },
        hideEnv: ['OPENAI_API_KEY'],
      });
      const { text } = await t.Bash.handler({
        command:
          'echo "keep=$KEEP key=${OPENAI_API_KEY:-none} tok=${ANTHROPIC_AUTH_TOKEN:-none}"; exit 3',
      });
      expect(text).toContain('keep=yes key=none tok=none');
      expect(text).toContain('[exit code 3]');
    },
  );

  // reason: the vercel runtime offers no Bash on Windows.
  it.skipIf(process.platform === 'win32')(
    'Bash kills a command that runs past its timeout',
    async () => {
      const started = Date.now();
      const { text } = await tools().Bash.handler({ command: 'sleep 20', timeout: 300 });
      expect(text).toContain('timed out after 300 ms');
      expect(Date.now() - started).toBeLessThan(10_000);
    },
  );

  it('refuses to load a file over the size limit into the daemon', async () => {
    writeFileSync(join(dir, 'huge.log'), '');
    truncateSync(join(dir, 'huge.log'), 11 * 1024 * 1024);
    await expect(tools().Read.handler({ file_path: 'huge.log' })).rejects.toThrow(/MB.*Bash/);
    await expect(
      tools().Edit.handler({ file_path: 'huge.log', old_string: 'a', new_string: 'b' }),
    ).rejects.toThrow(/MB/);
  });

  it('offers no Bash on Windows', () => {
    expect(Object.keys(tools({ platform: 'win32' }))).toEqual(['Read', 'Write', 'Edit']);
  });

  // reason: Seatbelt (sandbox-exec) exists only on macOS, and cannot be applied
  // from inside another Seatbelt sandbox (sandbox_apply: Operation not permitted, #932).
  it.runIf(seatbeltNests('vercel-builtin-tools'))(
    'Bash runs inside the Seatbelt authority mask',
    async () => {
      const { authorityMaskArgs } = await import('../orgrt/authority-mask.js');
      const home = join(dir, 'home');
      const work = join(dir, 'work');
      mkdirSync(join(home, '.monomind', 'dashboard-auth'), { recursive: true });
      mkdirSync(work, { recursive: true });
      writeFileSync(join(home, '.monomind', 'dashboard-auth', 'secret'), 'top-secret');
      const mask = authorityMaskArgs({
        home,
        env: { HOME: home },
        roots: [work],
        cwd: work,
        platform: 'darwin',
      });
      const { text } = await tools({ cwd: work, authorityMask: mask }).Bash.handler({
        command: `cat ${join(home, '.monomind', 'dashboard-auth', 'secret')}; echo after`,
      });
      expect(text).not.toContain('top-secret');
      expect(text).toContain('after');
    },
  );
});
