/**
 * Retired hook-handler.cjs subcommands: hook-handler.cjs has no `post-bash`
 * handler, so a PostToolUse/Bash entry an older init wrote only spawns a node
 * process per Bash call. `init` and `init upgrade` remove such monomind-owned
 * entries (and a matcher block left empty) and never touch a user's hooks.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type HooksByEvent,
  RETIRED_HOOK_HANDLERS,
  removeRetiredMonomindHooks,
} from '../src/init/hook-settings.js';
import { DEFAULT_INIT_OPTIONS, detectPlatform, type InitResult } from '../src/init/types.js';
import { executeUpgrade } from '../src/init/upgrade.js';
import { writeSettings } from '../src/init/write-settings.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, 'fixtures', 'settings', 'settings-2.16.2.json');
const HANDLER = join(here, '..', '..', '..', '..', '.claude', 'helpers', 'hook-handler.cjs');

const POST_BASH = `sh -c 'p="$CLAUDE_PROJECT_DIR"; exec node "$p/.claude/helpers/hook-handler.cjs" post-bash'`;
const USER_POST_BASH = 'my-tool post-bash';
const USER_BASH = { type: 'command', command: 'echo ran-bash' };

function commands(hooks: HooksByEvent | undefined): string[] {
  return Object.values(hooks ?? {}).flatMap((groups) =>
    groups.flatMap((g) => (g.hooks ?? []).map((h) => String(h.command))),
  );
}

function freshResult(): InitResult {
  return {
    success: true,
    platform: detectPlatform(),
    created: { directories: [], files: [] },
    updated: [],
    skipped: [],
    removed: [],
    errors: [],
    summary: { skillsCount: 0, commandsCount: 0, agentsCount: 0, hooksEnabled: 0 },
  };
}

describe('retired hook-handler subcommands', () => {
  it('post-bash has no handler in hook-handler.cjs', () => {
    const src = readFileSync(HANDLER, 'utf-8');
    for (const name of RETIRED_HOOK_HANDLERS) expect(src).not.toContain(`'${name}':`);
  });
});

describe('removeRetiredMonomindHooks', () => {
  it('drops the monomind post-bash entry and the matcher block it leaves empty', () => {
    const hooks: HooksByEvent = {
      PostToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: POST_BASH, timeout: 5 }] },
        { matcher: 'Read', hooks: [{ type: 'command', command: 'echo read' }] },
      ],
    };
    const { hooks: out, removed } = removeRetiredMonomindHooks(hooks);
    expect(removed).toEqual(['PostToolUse: hook-handler.cjs post-bash']);
    expect(out.PostToolUse).toEqual([
      { matcher: 'Read', hooks: [{ type: 'command', command: 'echo read' }] },
    ]);
  });

  it('keeps user hooks, also in the same block and also when named post-bash', () => {
    const hooks: HooksByEvent = {
      PostToolUse: [
        {
          matcher: 'Bash',
          hooks: [
            { type: 'command', command: POST_BASH },
            { ...USER_BASH },
            { type: 'command', command: USER_POST_BASH },
          ],
        },
      ],
    };
    const { hooks: out } = removeRetiredMonomindHooks(hooks);
    expect(commands(out)).toEqual([USER_BASH.command, USER_POST_BASH]);
  });

  it('changes nothing when no retired hook is present', () => {
    const hooks: HooksByEvent = { PostToolUse: [{ matcher: 'Bash', hooks: [{ ...USER_BASH }] }] };
    const { hooks: out, removed } = removeRetiredMonomindHooks(hooks);
    expect(removed).toEqual([]);
    expect(out).toEqual(hooks);
  });
});

describe('init and init upgrade on a settings.json with post-bash', () => {
  let dir: string;
  let settingsPath: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'retired-hooks-'));
    mkdirSync(join(dir, '.claude'), { recursive: true });
    settingsPath = join(dir, '.claude', 'settings.json');
    const s = JSON.parse(readFileSync(FIXTURE, 'utf-8'));
    s.hooks.PostToolUse.push({ matcher: 'Bash', hooks: [{ ...USER_BASH }] });
    writeFileSync(settingsPath, JSON.stringify(s, null, 2));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const read = () => JSON.parse(readFileSync(settingsPath, 'utf-8'));

  it('the fixture carries the dead entry', () => {
    expect(commands(read().hooks).some((c) => c.includes('hook-handler.cjs" post-bash'))).toBe(true);
  });

  it('init upgrade --settings removes it, reports it, keeps the user hook', async () => {
    const result = await executeUpgrade(dir, true);
    const after = commands(read().hooks);
    expect(after.some((c) => c.includes('post-bash'))).toBe(false);
    expect(after).toContain(USER_BASH.command);
    expect(result.settingsUpdated).toContain(
      'hooks.PostToolUse: hook-handler.cjs post-bash (removed: no such handler)',
    );
  });

  for (const force of [false, true]) {
    it(`init${force ? ' --force' : ''} removes it and keeps the user hook`, async () => {
      await writeSettings(dir, { ...DEFAULT_INIT_OPTIONS, targetDir: dir, force }, freshResult());
      const after = read();
      expect(commands(after.hooks).some((c) => c.includes('post-bash'))).toBe(false);
      expect(commands(after.hooks)).toContain(USER_BASH.command);
      const bashBlocks = after.hooks.PostToolUse.filter(
        (g: { matcher?: string }) => g.matcher === 'Bash',
      );
      expect(bashBlocks.every((g: { hooks: unknown[] }) => g.hooks.length > 0)).toBe(true);
    });
  }
});
