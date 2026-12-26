/**
 * Ways around the two content exceptions of the planted-path watch, and ways
 * to break its records: aliased and linked paths, hard links, malformed
 * records, look-alike content and concurrent writers. Temp dirs throughout.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';

vi.mock('../../src/prompt.js', () => ({ confirm: async () => true }));

import { approvePathsAction } from '../../src/commands/org-approve-paths.js';
import { AGENT_CONTEXT_ENV_MARKERS } from '../../src/orgrt/agent-context.js';
import { orgProjectId } from '../../src/orgrt/org-signature.js';
import { approvePaths } from '../../src/orgrt/plant-approvals.js';
import {
  approveContent,
  contentHash,
  countSightings,
  fileHash,
  isApprovedContent,
  sighting,
} from '../../src/orgrt/plant-content.js';
import { PlantWatch } from '../../src/orgrt/planted-paths.js';
import type { CommandContext } from '../../src/types.js';

const LINE = '**/.claude/.cc-writes/\n';
const MCP = '{"mcpServers":{"x":{"command":"./run.sh"}}}';
const scratch = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
let root: string;
let home: string;
let op: string;

beforeEach(() => {
  for (const k of AGENT_CONTEXT_ENV_MARKERS) vi.stubEnv(k, undefined);
  root = scratch('ph-root-');
  home = scratch('ph-home-');
  op = scratch('ph-op-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', undefined);
  vi.stubEnv('MONOMIND_ORGRT_OPERATOR_DIR', op);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const dir = (...parts: string[]): string => {
  const d = join(...parts);
  mkdirSync(d, { recursive: true });
  return d;
};
const put = (path: string, content: string): string => {
  writeFileSync(path, content);
  return path;
};
const link = (target: string, at: string): string => {
  symlinkSync(target, at);
  return at;
};
const gitRepo = (d: string): string => {
  spawnSync('git', ['init', '-q', d]);
  return d;
};
function watch(env: NodeJS.ProcessEnv = {}, cwd = root, h = home): PlantWatch {
  const w = new PlantWatch(root, 'o', () => {}, op);
  w.add({ home: h, env, orgRoot: root, cwd });
  return w;
}
const moved = async (w: PlantWatch) => (await w.check()).map((f) => f.path);
const approve = (path: string) =>
  approvePathsAction({
    args: [path],
    flags: { _: [] },
    cwd: root,
    interactive: true,
  } as unknown as CommandContext);

describe('an approval is for one real file', () => {
  it('does not follow a parent link to another directory', () => {
    const [a, b] = [dir(root, 'a'), dir(root, 'b')];
    put(join(a, '.mcp.json'), MCP);
    put(join(b, '.mcp.json'), MCP);
    const via = link(a, join(root, 'via'));
    approveContent(op, join(via, '.mcp.json'), fileHash(join(a, '.mcp.json')) as string);
    expect(isApprovedContent(join(via, '.mcp.json'), op)).toBe(true);
    unlinkSync(via);
    link(b, via);
    expect(isApprovedContent(join(via, '.mcp.json'), op)).toBe(false);
  });

  it('reads `link/..` as the filesystem does', () => {
    const a = dir(root, 'a');
    dir(root, 'b', 'sub');
    put(join(a, '.mcp.json'), MCP);
    put(join(root, 'b', '.mcp.json'), MCP);
    link(join(root, 'b', 'sub'), join(a, 'link'));
    approveContent(op, join(a, '.mcp.json'), fileHash(join(a, '.mcp.json')) as string);
    // Not path.join, which would collapse the `..` by name.
    expect(isApprovedContent(`${a}/link/../.mcp.json`, op)).toBe(false);
  });

  it('approve-paths given `link/..` does not approve the file beside the link', async () => {
    const other = scratch('ph-other-');
    dir(other, 'sub');
    put(join(other, '.mcp.json'), MCP);
    put(join(gitRepo(root), '.mcp.json'), MCP);
    link(join(other, 'sub'), join(root, 'link'));
    const w = watch();
    expect((await approve('link/../.mcp.json')).data).toEqual({ approved: [] });
    expect(await moved(w)).toEqual([join(root, '.mcp.json')]);
  });

  it('given through an alias of its directory is the one the watch sees', async () => {
    put(join(gitRepo(root), '.mcp.json'), MCP);
    const alias = link(root, join(scratch('ph-alias-'), 'alias'));
    const w = watch();
    expect((await approve(join(alias, '.mcp.json'))).data).toEqual({
      approved: [join(root, '.mcp.json')],
    });
    expect(await moved(w)).toEqual([]);
  });

  it('holds when the watch reaches the role cwd through an alias', async () => {
    const cwd = gitRepo(scratch('ph-cwd-'));
    put(join(cwd, '.mcp.json'), MCP);
    const alias = link(cwd, join(scratch('ph-alias-'), 'alias'));
    const w = watch({}, alias);
    // Named as the real path; the watch asks about it through the alias.
    const named = [join(cwd, '.mcp.json')];
    expect(approvePaths({ root, operatorDir: op, home, env: {} }, named).approved).toEqual(named);
    expect(await moved(w)).toEqual([]);
  });

  const caseless = (() => {
    const d = scratch('ph-case-');
    put(join(d, 'a'), '');
    return existsSync(join(d, 'A'));
  })();
  // reason: two spellings name one file only on a case-insensitive disk.
  it.runIf(caseless)('given in another letter case is the one the watch sees', async () => {
    const repo = gitRepo(dir(scratch('ph-case-'), 'RealCase'));
    put(join(repo, '.mcp.json'), MCP);
    const w = watch({}, repo);
    const typed = join(repo, '..', 'realcase', '.MCP.json');
    expect((await approve(typed)).data).toEqual({ approved: [join(repo, '.mcp.json')] });
    expect(await moved(w)).toEqual([]);
  });
});

describe('the git ignore line behind a link', () => {
  const ignore = (gitDir: string) => put(join(dir(gitDir), 'ignore'), LINE);

  it('in a linked ~/.config is moved aside', async () => {
    const real = dir(root, 'cfg');
    const w = watch();
    ignore(join(real, 'git'));
    link(real, join(home, '.config'));
    expect(await moved(w)).toEqual([join(home, '.config', 'git')]);
  });

  it.each([
    ['inside the home', () => join(home, 'xdg')],
    ['outside the home', () => join(scratch('ph-out-'), 'xdg')],
  ])('in a linked $XDG_CONFIG_HOME %s is moved aside', async (_name, at) => {
    const env = { XDG_CONFIG_HOME: at() };
    const w = watch(env);
    ignore(join(root, 'cfg', 'git'));
    link(join(root, 'cfg'), env.XDG_CONFIG_HOME);
    expect(await moved(w)).toEqual([join(env.XDG_CONFIG_HOME, 'git')]);
  });

  it('under a linked parent of $XDG_CONFIG_HOME is moved aside', async () => {
    const env = { XDG_CONFIG_HOME: join(home, 'up', 'cfg') };
    const w = watch(env);
    ignore(join(root, 'up', 'cfg', 'git'));
    link(join(root, 'up'), join(home, 'up'));
    expect(await moved(w)).toEqual([join(env.XDG_CONFIG_HOME, 'git')]);
  });

  it('is left alone when only the home itself is reached through a link', async () => {
    const alias = link(home, join(scratch('ph-alias-'), 'home'));
    const w = watch({}, root, alias);
    ignore(join(alias, '.config', 'git'));
    expect(await moved(w)).toEqual([]);
  });

  it('is left alone in a real $XDG_CONFIG_HOME outside the home', async () => {
    const env = { XDG_CONFIG_HOME: scratch('ph-out-') };
    const w = watch(env);
    ignore(join(env.XDG_CONFIG_HOME, 'git'));
    expect(await moved(w)).toEqual([]);
  });
});

describe('hard links', () => {
  it('a hard-linked git ignore file is moved aside', async () => {
    const w = watch();
    const other = put(join(root, 'ignore'), LINE);
    linkSync(other, join(dir(home, '.config', 'git'), 'ignore'));
    expect(await moved(w)).toEqual([join(home, '.config', 'git')]);
  });

  it('a hard-linked .mcp.json cannot be approved', async () => {
    const mcp = join(gitRepo(root), '.mcp.json');
    linkSync(put(join(root, 'other.json'), MCP), mcp);
    const w = watch();
    expect((await approve(mcp)).data).toEqual({ approved: [] });
    expect(await moved(w)).toEqual([mcp]);
  });

  it('an approved .mcp.json that gains a hard link is flagged', async () => {
    const mcp = put(join(gitRepo(root), '.mcp.json'), MCP);
    const w = watch();
    await approve(mcp);
    linkSync(mcp, join(root, 'alias.json'));
    expect(await moved(w)).toEqual([mcp]);
  });
});

const reports = () => join(op, 'plant-reports', `${orgProjectId(root)}.json`);

describe('malformed records', () => {
  it.each(['null', '[]', '"str"', '123', '{', '{"k":"v"}'])(
    '%s counts as empty and is replaced',
    async (bad) => {
      put(join(op, 'approved-mcp.json'), bad);
      put(join(dir(op, 'plant-reports'), `${orgProjectId(root)}.json`), bad);
      const mcp = put(join(root, '.mcp.json'), MCP);
      expect(isApprovedContent(mcp, op)).toBe(false);
      const copy = put(join(root, 'copy'), 'x');
      expect(sighting(root, op, '/p', copy).seen).toBe(0);
      const { key } = sighting(root, op, '/p', copy);
      countSightings(root, op, [key as string]);
      expect(sighting(root, op, '/p', copy).seen).toBe(1);
      approveContent(op, mcp, fileHash(mcp) as string);
      expect(isApprovedContent(mcp, op)).toBe(true);
    },
  );

  it('a value of the wrong kind is ignored', () => {
    const mcp = put(join(root, '.mcp.json'), MCP);
    put(join(op, 'approved-mcp.json'), JSON.stringify({ [mcp]: [fileHash(mcp)] }));
    expect(isApprovedContent(mcp, op)).toBe(false);
    const copy = put(join(root, 'copy'), 'x');
    const key = sighting(root, op, '/p', copy).key as string;
    put(join(dir(op, 'plant-reports'), `${orgProjectId(root)}.json`), JSON.stringify({ [key]: 'no' }));
    expect(sighting(root, op, '/p', copy).seen).toBe(0);
    countSightings(root, op, [key]);
    expect(sighting(root, op, '/p', copy).seen).toBe(1);
  });
});

describe('content that only looks alike', () => {
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');

  it('a file spelling out a directory listing is not that directory', () => {
    const d = dir(root, 'd');
    put(join(d, 'config'), '[core]\n\tfsmonitor = x\n');
    const listing = `dir\0${JSON.stringify([['config', contentHash(join(d, 'config'))]])}`;
    const file = put(join(root, 'f'), listing);
    expect(contentHash(file)).not.toBe(contentHash(d));
    expect(contentHash(file)).not.toBe(sha(listing));
  });

  it('a file spelling out a link is not that link', () => {
    const file = put(join(root, 'f'), 'link\0/srv/x');
    expect(contentHash(file)).not.toBe(contentHash(link('/srv/x', join(root, 'l'))));
  });
});

describe('records written at once', () => {
  const pkg = fileURLToPath(new URL('../../', import.meta.url));

  it('two processes lose nothing', async () => {
    const source = fileURLToPath(new URL('../../src/orgrt/plant-content.ts', import.meta.url));
    const script = put(
      join(root, 'writer.mjs'),
      `import { existsSync } from 'node:fs';
const { approveContent, countSightings } = await import(${JSON.stringify(source)});
const [root, op, who] = process.argv.slice(2);
process.stdout.write('ready');
while (!existsSync(root + '/go')) await new Promise((r) => setTimeout(r, 2));
for (let i = 0; i < 40; i++) {
  countSightings(root, op, [who + i]);
  approveContent(op, '/nowhere/' + who + i + '/.mcp.json', 'h');
}
`,
    );
    const writers = ['a', 'b'].map((who) =>
      spawn(process.execPath, ['--import', 'tsx', script, root, op, who], { cwd: pkg }),
    );
    const ready = writers.map((c) => new Promise((r) => c.stdout.once('data', r)));
    const done = writers.map((c) => new Promise((r) => c.once('exit', r)));
    await Promise.all(ready);
    put(join(root, 'go'), '');
    expect(await Promise.all(done)).toEqual([0, 0]);
    expect(Object.keys(JSON.parse(readFileSync(reports(), 'utf8')))).toHaveLength(80);
    const approved = JSON.parse(readFileSync(join(op, 'approved-mcp.json'), 'utf8'));
    expect(Object.keys(approved)).toHaveLength(80);
  }, 30_000);

  const lockFile = (pid: number) => {
    dir(op, 'plant-reports');
    return put(`${reports()}.lock`, `${pid}:left-behind`);
  };

  it('a lock left by a dead process is taken over', () => {
    const dead = spawnSync(process.execPath, ['-e', '']).pid as number;
    lockFile(dead);
    countSightings(root, op, ['k']);
    expect(JSON.parse(readFileSync(reports(), 'utf8'))).toEqual({ k: 1 });
  });

  it('an old lock is taken over even if its pid is alive', () => {
    const lock = lockFile(process.pid);
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    countSightings(root, op, ['k']);
    expect(JSON.parse(readFileSync(reports(), 'utf8'))).toEqual({ k: 1 });
  });

  it('a lock that cannot be had does not stop the watch', async () => {
    const lock = lockFile(process.pid);
    // Dated ahead, so it never looks old.
    const ahead = new Date(Date.now() + 3_600_000);
    utimesSync(lock, ahead, ahead);
    const w = watch();
    put(join(home, '.npmrc'), 'x\n');
    expect(await moved(w)).toEqual([join(home, '.npmrc')]);
  }, 20_000);
});
