/**
 * `monomind init --setup-dir <dir>` (#868): a Claude Code init into <dir>,
 * then pointed back at the project — hooks run the helpers in <dir>, and
 * MONOMIND_SETUP_DIR/MONOMIND_SETUP_PROJECT move .monomind/ and .swarm/ there.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executeInit } from './executor.js';
import { RESOLVE_PROJECT_DIR_ASSIGN } from './settings-generator-hooks.js';
import { DEFAULT_INIT_OPTIONS } from './types.js';

export interface SetupDirOptions {
  project: string;
  setupDir: string;
  force?: boolean;
  sourceBaseDir?: string;
}

export interface SetupDirResult {
  errors: string[];
  project: string;
  setupDir: string;
  env: Record<string, string>;
  launchArgs: string[];
}

/** Real path of `p`, which may not exist yet. */
function realTarget(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    return parent === abs ? abs : path.join(realTarget(parent), path.basename(abs));
  }
}

function contains(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function editJson(file: string, edit: (json: any) => void): void {
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(json);
  fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
}

function pointAtProject(setupDir: string, env: Record<string, string>): void {
  const move = (command: string) =>
    command.replaceAll(RESOLVE_PROJECT_DIR_ASSIGN, 'p="$MONOMIND_SETUP_DIR";');
  editJson(path.join(setupDir, '.claude', 'settings.json'), (settings) => {
    if (settings.statusLine) settings.statusLine.command = move(settings.statusLine.command);
    for (const groups of Object.values(settings.hooks ?? {}) as any[]) {
      for (const group of groups) {
        for (const hook of group.hooks) hook.command = move(hook.command);
      }
    }
    settings.env = { ...settings.env, ...env };
    // The session can write to an --add-dir folder: keep it off its own permissions.
    const own = `/${setupDir.split(path.sep).join('/')}`;
    const deny = [`Write(${own}/.claude/settings*)`, `Edit(${own}/.claude/settings*)`];
    settings.permissions.deny = [...new Set([...settings.permissions.deny, ...deny])];
  });
  editJson(path.join(setupDir, '.mcp.json'), (mcp) => {
    for (const server of Object.values(mcp.mcpServers) as any[]) {
      server.env = { ...server.env, ...env };
    }
  });
}

export async function initSetupDir(opts: SetupDirOptions): Promise<SetupDirResult> {
  const project = realTarget(opts.project);
  const setupDir = realTarget(opts.setupDir);
  const env = { MONOMIND_SETUP_DIR: setupDir, MONOMIND_SETUP_PROJECT: project };
  const result: SetupDirResult = {
    errors: [],
    project,
    setupDir,
    env,
    launchArgs: [
      '--settings',
      path.join(setupDir, '.claude', 'settings.json'),
      '--mcp-config',
      path.join(setupDir, '.mcp.json'),
      '--add-dir',
      setupDir,
    ],
  };

  if (contains(project, setupDir) || contains(setupDir, project)) {
    result.errors.push('The setup folder must be outside the project (and must not contain it).');
  } else if (setupDir === realTarget(os.homedir())) {
    result.errors.push('The setup folder must not be your home directory.');
  }
  if (result.errors.length > 0) return result;

  fs.mkdirSync(setupDir, { recursive: true });
  const init = await executeInit({
    ...DEFAULT_INIT_OPTIONS,
    targetDir: setupDir,
    force: opts.force ?? false,
    sourceBaseDir: opts.sourceBaseDir,
    selectedPlatforms: ['claude'],
    platformTrees: [],
    // The code graph and memory database are built on first use, for the project.
    components: { ...DEFAULT_INIT_OPTIONS.components, monograph: false },
    initMemory: false,
    installClaudeCode: false,
    deferDoctor: true,
    noRegister: true,
    headless: true,
  });
  result.errors.push(...init.errors);
  if (init.success) pointAtProject(setupDir, env);
  return result;
}
