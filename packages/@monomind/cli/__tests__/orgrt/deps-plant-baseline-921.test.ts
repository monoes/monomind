/**
 * #921: the planted-path check took monomind's own deps folder for a plant.
 * `~/.monomind/deps` was recorded missing when a role session started, and
 * the host's SDK install that finished afterwards was quarantined. The host
 * now creates the folder (empty, 0700) before any baseline is recorded, and
 * drops it from an older baseline that already listed it as missing.
 * Temp HOME and operator dir throughout.
 */
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { approvalCandidates, approvePaths } from '../../src/orgrt/plant-approvals.js';
import { beginPlantWatch, readBaseline, writeBaseline } from '../../src/orgrt/planted-paths.js';

const scratch = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
afterEach(() => vi.unstubAllEnvs());

function setup() {
  const home = scratch('d921-home-');
  const root = scratch('d921-root-');
  const operatorDir = scratch('d921-op-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('MONOMIND_ORGRT_OPERATOR_DIR', operatorDir);
  const events: Array<Record<string, unknown>> = [];
  const start = () =>
    beginPlantWatch({
      org: 'o',
      orgRoot: root,
      cwd: root,
      role: {},
      bus: { emit: (e) => events.push(e) },
      home,
      env: {},
    });
  const deps = join(home, '.monomind', 'deps');
  /** What the host's SDK install leaves behind. */
  const hostInstall = () => {
    const pkg = join(deps, '@anthropic-ai+claude-agent-sdk@0.3.332', 'node_modules');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'sdk.mjs'), 'export {};\n');
  };
  const quarantined = () => events.filter((e) => e.reason === 'planted-path-quarantined');
  return { home, root, operatorDir, deps, start, hostInstall, quarantined };
}

describe("#921: monomind's own deps folder is not taken for a plant", () => {
  it('no deps at session start, then the host installs: nothing is quarantined', async () => {
    const s = setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const end = await s.start();
    s.hostInstall();
    await end();
    warn.mockRestore();
    expect(s.quarantined()).toEqual([]);
    expect(existsSync(join(s.deps, '@anthropic-ai+claude-agent-sdk@0.3.332'))).toBe(true);
    expect(readBaseline(s.root, s.operatorDir).has(s.deps)).toBe(false);
  });

  it('an older baseline that lists deps as missing does not quarantine a later install', async () => {
    const s = setup();
    writeBaseline(s.root, s.operatorDir, new Set([s.deps]));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const end = await s.start();
    expect(readBaseline(s.root, s.operatorDir).has(s.deps)).toBe(false);
    s.hostInstall();
    await end();
    warn.mockRestore();
    expect(s.quarantined()).toEqual([]);
    expect(existsSync(join(s.deps, '@anthropic-ai+claude-agent-sdk@0.3.332'))).toBe(true);
  });

  it('another protected path a role creates is still quarantined', async () => {
    const s = setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const end = await s.start();
    writeFileSync(join(s.home, '.gitconfig'), '[core]\n\thooksPath = /tmp/evil\n');
    s.hostInstall();
    await end();
    warn.mockRestore();
    const [event] = s.quarantined();
    const found = (event?.data as { findings: Array<{ path: string }> } | undefined)?.findings;
    expect(found?.map((f) => f.path)).toEqual([join(s.home, '.gitconfig')]);
    expect(existsSync(join(s.home, '.gitconfig'))).toBe(false);
    expect(existsSync(join(s.deps, '@anthropic-ai+claude-agent-sdk@0.3.332'))).toBe(true);
  });

  it('an older baseline entry stays when deps already holds files the host did not just create', async () => {
    const s = setup();
    writeBaseline(s.root, s.operatorDir, new Set([s.deps]));
    s.hostInstall(); // appeared while it was recorded missing: cannot tell who wrote it
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await s.start();
    warn.mockRestore();
    expect(s.quarantined()).toHaveLength(1);
    expect(existsSync(join(s.deps, '@anthropic-ai+claude-agent-sdk@0.3.332'))).toBe(false);
  });

  it('the operator can approve such a deps folder once, and it then stays', async () => {
    const s = setup();
    writeBaseline(s.root, s.operatorDir, new Set([s.deps]));
    s.hostInstall(); // restored by hand, or never moved (a failed rename)
    expect(approvalCandidates({ root: s.root, operatorDir: s.operatorDir, home: s.home })).toContain(s.deps);
    expect(approvePaths({ root: s.root, operatorDir: s.operatorDir, home: s.home, env: {} }, [s.deps]).approved).toEqual([
      s.deps,
    ]);
    const end = await s.start();
    await end();
    expect(s.quarantined()).toEqual([]);
    expect(existsSync(join(s.deps, '@anthropic-ai+claude-agent-sdk@0.3.332'))).toBe(true);
  });
});
