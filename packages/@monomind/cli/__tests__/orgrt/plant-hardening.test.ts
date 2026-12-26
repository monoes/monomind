/**
 * Ways around the two content exceptions of the planted-path watch, and ways
 * to break its records: aliased and linked paths, hard links, malformed
 * records, look-alike content and concurrent writers. Temp dirs throughout.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';

vi.mock('../../src/prompt.js', () => ({ confirm: async () => true }));

import { approvePathsAction } from '../../src/commands/org-approve-paths.js';
import { AGENT_CONTEXT_ENV_MARKERS } from '../../src/orgrt/agent-context.js';
import { orgProjectId } from '../../src/orgrt/org-signature.js';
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
    const file = put(join(root, 'f'), 'link\0/tmp/x');
    expect(contentHash(file)).not.toBe(contentHash(link('/tmp/x', join(root, 'l'))));
  });
});
