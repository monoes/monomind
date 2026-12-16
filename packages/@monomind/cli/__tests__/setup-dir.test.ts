/**
 * #868: `monomind init --setup-dir <dir>` keeps the assistant setup files
 * outside the project. A session (every generated hook) must leave the
 * project tree byte-identical.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initSetupDir } from '../src/init/setup-dir.js';
import { getMonomindDataRoot } from '../src/utils/paths.js';
import { monomindDir, swarmDir } from '../src/utils/setup-dir.mjs';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

function snapshot(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) out.push(`${r}/`, ...snapshot(dir, r));
    else
      out.push(
        `${r} ${createHash('sha256')
          .update(fs.readFileSync(path.join(dir, r)))
          .digest('hex')}`,
      );
  }
  return out.sort();
}

describe('init --setup-dir (#868)', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mm-setup-')));
  const project = path.join(tmp, 'project');
  const setup = path.join(tmp, 'my setup');
  let before: string[];

  beforeAll(async () => {
    fs.mkdirSync(path.join(project, 'src'), { recursive: true });
    fs.writeFileSync(path.join(project, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(project, 'package.json'), '{"name":"p","version":"1.0.0"}\n');
    execFileSync('git', ['init', '-q', project]);
    before = snapshot(project);
    const result = await initSetupDir({ project, setupDir: setup, sourceBaseDir: repoRoot });
    expect(result.errors).toEqual([]);
  }, 120000);

  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('writes the setup files outside and nothing into the project', () => {
    for (const f of ['.claude/settings.json', '.mcp.json', '.monomind']) {
      expect(fs.existsSync(path.join(setup, f)), f).toBe(true);
    }
    expect(snapshot(project)).toEqual(before);
  });

  it('points settings and MCP env at the two folders', () => {
    const env = { MONOMIND_SETUP_DIR: setup, MONOMIND_SETUP_PROJECT: project };
    const settings = JSON.parse(
      fs.readFileSync(path.join(setup, '.claude', 'settings.json'), 'utf8'),
    );
    const mcp = JSON.parse(fs.readFileSync(path.join(setup, '.mcp.json'), 'utf8'));
    expect(settings.env).toMatchObject(env);
    expect(mcp.mcpServers.monomind.env).toMatchObject(env);
  });

  it('is safe to run again', async () => {
    const file = path.join(setup, '.claude', 'settings.json');
    const settings = fs.readFileSync(file, 'utf8');
    const result = await initSetupDir({ project, setupDir: setup, sourceBaseDir: repoRoot });
    expect(result.errors).toEqual([]);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(JSON.parse(settings));
    expect(snapshot(project)).toEqual(before);
  }, 120000);

  it('runs every generated hook without touching the project', () => {
    const settings = JSON.parse(
      fs.readFileSync(path.join(setup, '.claude', 'settings.json'), 'utf8'),
    );
    const commands: string[] = [settings.statusLine.command];
    for (const groups of Object.values(
      settings.hooks as Record<string, { hooks: { command: string }[] }[]>,
    )) {
      for (const g of groups) commands.push(...g.hooks.map((h) => h.command));
    }
    const payload = JSON.stringify({
      session_id: 's1',
      cwd: project,
      prompt: 'fix the parser bug in src/a.ts',
      tool_name: 'Edit',
      tool_input: { file_path: path.join(project, 'src', 'a.ts'), command: 'ls' },
    });
    for (const command of commands) {
      const r = spawnSync('sh', ['-c', command], {
        cwd: project,
        input: payload,
        encoding: 'utf8',
        timeout: 30000,
        env: {
          ...process.env,
          ...settings.env,
          CLAUDE_PROJECT_DIR: project,
          MONOMIND_DASHBOARD_AUTOSTART: '0',
        },
      });
      expect(`${r.stderr}`, command).not.toContain('MODULE_NOT_FOUND');
      expect(snapshot(project), command).toEqual(before);
    }
    expect(snapshot(project)).toEqual(before);
    expect(fs.existsSync(path.join(setup, '.monomind', 'data'))).toBe(true);
    // The helper self-heal runs `doctor --fix` in the project, detached.
    expect(fs.existsSync(path.join(setup, '.monomind', 'helpers-heal-check.json'))).toBe(false);
  }, 180000);

  it("keeps enforcing the project's own gate override", () => {
    const settings = JSON.parse(
      fs.readFileSync(path.join(setup, '.claude', 'settings.json'), 'utf8'),
    );
    const preBash = settings.hooks.PreToolUse.find((g: any) => g.matcher === 'Bash').hooks[0];
    const run = () => {
      const r = spawnSync('sh', ['-c', preBash.command], {
        cwd: project,
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'frobnicate --all' } }),
        encoding: 'utf8',
        timeout: 30000,
        env: { ...process.env, ...settings.env, CLAUDE_PROJECT_DIR: project },
      });
      // The block decision goes to stderr, with exit code 2.
      return r.stderr;
    };
    const write = (root: string, source: string) => {
      const dir = path.join(root, '.monomind', 'guidance');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'active-gates.json'),
        JSON.stringify({ destructivePatterns: [{ source, flags: '' }] }),
      );
    };
    expect(run()).not.toContain('"block"');
    // One written into the setup folder applies when the project has none...
    write(setup, 'frobnicate');
    expect(run()).toContain('"block"');
    // ...and a project's own file is never replaced by the setup folder's.
    write(setup, 'nothing-matches-this');
    write(project, 'frobnicate');
    try {
      expect(run()).toContain('"block"');
    } finally {
      fs.rmSync(path.join(project, '.monomind'), { recursive: true });
      fs.rmSync(path.join(setup, '.monomind', 'guidance'), { recursive: true });
    }
  });

  it('redirects only the declared project', () => {
    process.env.MONOMIND_SETUP_DIR = setup;
    process.env.MONOMIND_SETUP_PROJECT = project;
    try {
      expect(monomindDir(project)).toBe(path.join(setup, '.monomind'));
      expect(swarmDir(project)).toBe(path.join(setup, '.swarm'));
      expect(getMonomindDataRoot(project)).toBe(path.join(setup, '.monomind'));
      expect(monomindDir(os.homedir())).toBe(path.join(os.homedir(), '.monomind'));
    } finally {
      delete process.env.MONOMIND_SETUP_DIR;
      delete process.env.MONOMIND_SETUP_PROJECT;
    }
    expect(monomindDir(project)).toBe(path.join(project, '.monomind'));
  });

  it('refuses a setup folder inside the project', async () => {
    const result = await initSetupDir({ project, setupDir: path.join(project, '.x') });
    expect(result.errors.join()).toMatch(/outside/);
    expect(snapshot(project)).toEqual(before);
  });
});
