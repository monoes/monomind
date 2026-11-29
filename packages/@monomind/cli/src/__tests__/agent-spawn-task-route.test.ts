import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandContext, CommandResult } from '../types.js';

// `agent spawn --task` routes to a slug; the route layer can name an agent
// the project's registry does not carry (opt-in pack defaults, ALL_ROUTES,
// general-purpose). The routed slug gets the same registry check as --type.
const route = vi.fn();
const pickAgents = vi.fn();
vi.mock('../routing/route-layer-factory.js', () => ({
  createConfiguredRouteLayer: async () => ({ route }),
}));
vi.mock('../routing/agent-pick.js', () => ({ pickAgents }));

const { spawnCommand } = await import('../commands/agent-lifecycle.js');

let dir: string;
let originalCwd: () => string;
const ctx = (task: string): CommandContext => ({
  args: [],
  flags: { task, _: [] },
  cwd: dir,
  interactive: false,
});
const storePath = () => join(dir, '.monomind', 'agents', 'store.json');
const spawnedType = () =>
  (Object.values(JSON.parse(readFileSync(storePath(), 'utf-8')).agents)[0] as { agentType: string })
    .agentType;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-spawn-route-r1-'));
  process.env.MONOMIND_CWD = dir;
  mkdirSync(join(dir, '.monomind'), { recursive: true });
  writeFileSync(
    join(dir, '.monomind', 'registry.json'),
    JSON.stringify({ agents: [{ slug: 'tester', name: 'tester' }] }),
  );
  originalCwd = process.cwd;
  process.cwd = () => dir;
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  route.mockResolvedValue({ agentSlug: 'not-installed', method: 'keyword', confidence: 0.8 });
});

afterEach(() => {
  vi.restoreAllMocks();
  route.mockReset();
  pickAgents.mockReset();
  process.cwd = originalCwd;
  delete process.env.MONOMIND_CWD;
  rmSync(dir, { recursive: true, force: true });
});

describe('agent spawn --task checks the routed agent is installed', () => {
  it('falls back to the top pick when the routed agent is not in the registry', async () => {
    pickAgents.mockResolvedValue({ method: 'keyword', agents: [{ type: 'tester' }] });
    const r = (await spawnCommand.action?.(ctx('write tests'))) as CommandResult;
    expect(r.success).toBe(true);
    expect(spawnedType()).toBe('tester');
  });

  it('refuses with exit 1 when neither the route nor the pick is installed', async () => {
    pickAgents.mockResolvedValue({ method: 'fallback', agents: [{ type: 'coder' }] });
    const r = (await spawnCommand.action?.(ctx('write tests'))) as CommandResult;
    expect(r).toEqual({ success: false, exitCode: 1 });
    expect(existsSync(storePath())).toBe(false);
  });

  it('keeps a routed agent the registry carries', async () => {
    route.mockResolvedValue({ agentSlug: 'tester', method: 'keyword', confidence: 0.8 });
    const r = (await spawnCommand.action?.(ctx('write tests'))) as CommandResult;
    expect(r.success).toBe(true);
    expect(spawnedType()).toBe('tester');
    expect(pickAgents).not.toHaveBeenCalled();
  });
});
