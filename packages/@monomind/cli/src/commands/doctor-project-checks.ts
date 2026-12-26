/**
 * Doctor — project/monomind health checks
 * Config, memory, API keys, MCP, monograph, helpers, routing, gates, gitignore, worker metrics
 */

import { execSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { mcpAddHint } from '../platform-adapters/renderers/mcp.js';
import { configManager } from '../services/config-file-manager.js';
import { CONFIG_JSON_CANDIDATE_PATHS, CONFIG_YAML_CANDIDATE_PATHS } from '../utils/paths.js';
import { type HealthCheck, MAX_DOCTOR_CONFIG_BYTES } from './doctor-env-checks.js';
import {
  extractServerExec,
  findEnabledMonomindEntry,
  hasDisabledMonomindEntry,
  parseCodexTomlMcp,
  stripJsonc,
} from './doctor-mcp-parse.js';

export {
  checkDeprecatedSkills,
  findDeprecatedCommands,
  findDeprecatedSkills,
} from './doctor-deprecated-checks.js';
export { checkGitignoreCoverage, fixGitignoreCoverage } from './doctor-gitignore-checks.js';
export { checkGuidanceGates, checkHelpersFresh, fixStaleHelpers } from './doctor-helpers-checks.js';
export {
  checkDocumentExtractors,
  checkKnowledgeCorpus,
  checkMemoryDatabase,
  checkMemoryKnowledgeGraph,
  checkMemoryProficiency,
  checkProjectRoot,
  checkSecondBrainModel,
  fixKnowledgeCorpus,
  fixPostTaskGraphEntries,
} from './doctor-memory-checks.js';
export {
  checkMonoesMemory,
  checkMonograph,
  checkMonographFreshness,
  checkMonographSemantic,
} from './doctor-monograph-checks.js';
export { checkAgentRegistry, checkMonoesIntegration } from './doctor-routing-checks.js';
export { checkMetricsFreshness, checkSecurityAuditFindings } from './doctor-worker-checks.js';

export type { HealthCheck };

export async function checkConfigFile(): Promise<HealthCheck> {
  // Validate the file the CLI actually loads first (findConfig also honours MONOMIND_CONFIG).
  const loaded = configManager.findConfig(process.cwd());
  const jsonPaths = loaded
    ? [relative(process.cwd(), loaded), ...CONFIG_JSON_CANDIDATE_PATHS]
    : CONFIG_JSON_CANDIDATE_PATHS;
  for (const configPath of jsonPaths) {
    if (existsSync(configPath) && statSync(configPath).size <= MAX_DOCTOR_CONFIG_BYTES) {
      try {
        JSON.parse(readFileSync(configPath, 'utf8'));
        return { name: 'Config File', status: 'pass', message: `Found: ${configPath}` };
      } catch {
        return {
          name: 'Config File',
          status: 'fail',
          message: `Invalid JSON: ${configPath}`,
          fix: 'Fix JSON syntax in config file',
        };
      }
    }
  }
  const yamlPaths = CONFIG_YAML_CANDIDATE_PATHS;
  for (const configPath of yamlPaths) {
    if (existsSync(configPath))
      return { name: 'Config File', status: 'pass', message: `Found: ${configPath}` };
  }
  return {
    name: 'Config File',
    status: 'warn',
    message: 'No config file (using defaults)',
    fix: 'monomind config init',
  };
}

export async function checkApiKeys(): Promise<HealthCheck> {
  const keys = ['ANTHROPIC_API_KEY', 'CLAUDE_API_KEY', 'OPENAI_API_KEY'];
  const found = keys.filter((k) => process.env[k]);
  const inClaudeCode = !!(
    process.env.CLAUDE_CODE ||
    process.env.CLAUDE_PROJECT_DIR ||
    process.env.MCP_SESSION_ID
  );
  let claudeCliAvailable = false;
  try {
    execSync('claude --version', {
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 5000,
      windowsHide: true,
    });
    claudeCliAvailable = true;
  } catch {
    /* not on PATH */
  }

  if (found.includes('ANTHROPIC_API_KEY') || found.includes('CLAUDE_API_KEY')) {
    return { name: 'API Keys', status: 'pass', message: `Found: ${found.join(', ')}` };
  } else if (inClaudeCode) {
    return {
      name: 'API Keys',
      status: 'pass',
      message: 'Claude Code manages auth (no direct API key needed)',
    };
  } else if (claudeCliAvailable) {
    return {
      name: 'API Keys',
      status: 'pass',
      message: 'Using Claude Code CLI auth (no direct API key needed)',
    };
  } else if (found.length > 0) {
    return {
      name: 'API Keys',
      status: 'warn',
      message: `Found: ${found.join(', ')} (no Claude key)`,
      fix: 'export ANTHROPIC_API_KEY=...',
    };
  }
  return {
    name: 'API Keys',
    status: 'warn',
    message: 'Claude Code CLI not found — monomind works best on top of Claude Code',
    fix: 'npm install -g @anthropic-ai/claude-code  # then: claude login',
  };
}

export interface McpCheckOptions {
  /** The project to read the configs of; the current directory by default. */
  cwd?: string;
  /**
   * Actually start the configured monomind server and speak `initialize`
   * (i-312). Off by default: the plain `monomind doctor` run must not spawn a
   * subprocess — with an `npx`-based entry that can mean a package download —
   * on every invocation. `doctor -c mcp` opts in.
   */
  probe?: boolean;
  /** Probe budget; defaults to MCP_PROBE_TIMEOUT_MS. */
  timeoutMs?: number;
}

/** The release that added the Monomind Mesh (session names, mesh_send/mesh_inbox). */
const MESH_SINCE = [2, 28, 0];

/**
 * An entry that pins the server to a release before the mesh: its sessions get no mesh name and
 * cannot message each other. Only an explicit version counts; `@latest` and unpinned entries pass.
 */
function preMeshPin(entry: unknown): string | undefined {
  const { command, args } = extractServerExec(entry);
  const line = [command, ...args].filter(Boolean).join(' ');
  const m = /(?:^|[\s=])(?:monomind|@monoes\/monomindcli)@(\d+)\.(\d+)\.(\d+)\b/.exec(line);
  if (!m) return undefined;
  const v = m.slice(1, 4).map(Number);
  const i = v.findIndex((n, k) => n !== MESH_SINCE[k]);
  return i >= 0 && v[i] < MESH_SINCE[i] ? v.join('.') : undefined;
}

/**
 * `~/.claude.json` keeps per-project state for every project Claude Code has opened (older
 * releases also kept prompt history there), so it outgrows MAX_DOCTOR_CONFIG_BYTES on busy
 * machines. Parsing even this much takes well under a second.
 */
const MAX_CLAUDE_GLOBAL_CONFIG_BYTES = 64 * 1024 * 1024;

/** The servers one config source registers; `fix` replaces the hand-edit hint for a pin. */
export interface McpSource {
  label: string;
  servers: Record<string, unknown>;
  fix?: string;
}

const namesMonomind = (servers: unknown): servers is Record<string, unknown> =>
  findEnabledMonomindEntry(servers) !== undefined;

/** Claude Code's global config: the legacy `<config dir>/.config.json` when it exists, else `.claude.json` in $CLAUDE_CONFIG_DIR or $HOME. */
function claudeGlobalConfigPath(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  const legacy = join(dir || join(homedir(), '.claude'), '.config.json');
  return existsSync(legacy) ? legacy : join(dir || homedir(), '.claude.json');
}

/**
 * The `claude mcp add` scopes kept in the global config: local (`projects[<cwd>].mcpServers`) and
 * user (top-level `mcpServers`). That file exists on every Claude Code machine and its server maps
 * are usually empty, so a scope counts only when it names monomind.
 */
export function claudeConfigScopes(dir?: string): { local?: McpSource; user?: McpSource } {
  const path = claudeGlobalConfigPath();
  try {
    if (!existsSync(path) || statSync(path).size > MAX_CLAUDE_GLOBAL_CONFIG_BYTES) return {};
    const config = JSON.parse(readFileSync(path, 'utf8'));
    const cwd = resolve(dir ?? process.cwd());
    const project = config.projects?.[cwd] ?? config.projects?.[realpathSync(cwd)];
    const add = mcpAddHint();
    return {
      local: namesMonomind(project?.mcpServers)
        ? {
            label: `${path} (local scope for ${cwd})`,
            servers: project.mcpServers,
            fix: `claude mcp remove monomind -s local && ${add}`,
          }
        : undefined,
      user: namesMonomind(config.mcpServers)
        ? {
            label: `${path} (user scope)`,
            servers: config.mcpServers,
            fix: `claude mcp remove monomind -s user && ${add.replace('claude mcp add', 'claude mcp add -s user')}`,
          }
        : undefined,
    };
  } catch {
    return {};
  }
}

export function readMcpConfigFile(configPath: string): McpSource | undefined {
  if (!existsSync(configPath) || statSync(configPath).size > MAX_DOCTOR_CONFIG_BYTES)
    return undefined;
  const raw = readFileSync(configPath, 'utf8');
  if (configPath.endsWith('.toml')) {
    const servers = parseCodexTomlMcp(raw);
    return servers ? { label: configPath, servers } : undefined;
  }
  const content = JSON.parse(stripJsonc(raw));
  return { label: configPath, servers: content.mcpServers || content.mcp || content.servers || {} };
}

async function mcpSourceVerdict(source: McpSource, options: McpCheckOptions): Promise<HealthCheck> {
  const { label, servers } = source;
  const count = Object.keys(servers).length;
  const enabled = findEnabledMonomindEntry(servers);
  if (!enabled) {
    if (hasDisabledMonomindEntry(servers)) {
      return {
        name: 'MCP Servers',
        status: 'warn',
        message: `${count} servers (monomind disabled in ${label})`,
        fix: `Set enabled to true for monomind in ${label}`,
      };
    }
    return {
      name: 'MCP Servers',
      status: 'warn',
      message: `${count} servers (monomind not found)`,
      fix: mcpAddHint(),
    };
  }
  const entry = enabled.entry;
  const pinned = preMeshPin(entry);
  if (pinned)
    return {
      name: 'MCP Servers',
      status: 'warn',
      message: `monomind MCP server pinned to ${pinned} in ${label}: the Monomind Mesh needs ${MESH_SINCE.join('.')}+, so sessions get no mesh name and cannot message each other`,
      fix: source.fix ?? `Pin ${MESH_SINCE.join('.')} or later (or monomind@latest) in ${label}`,
    };
  if (options.probe) return await probeConfiguredMcpServer(entry, count, label, options.timeoutMs);
  return {
    name: 'MCP Servers',
    status: 'pass',
    message: `${count} servers (monomind configured)`,
  };
}

export async function checkMcpServers(options: McpCheckOptions = {}): Promise<HealthCheck> {
  const { local, user } = claudeConfigScopes(options.cwd);
  // Prefer the first source that registers an enabled monomind server. A
  // platform config without monomind (e.g. an unrelated opencode.json) must
  // not hide a valid registration found in another source.
  const sources: Array<string | McpSource | undefined> = [
    local,
    join(homedir(), '.claude/claude_desktop_config.json'),
    join(homedir(), '.config/claude/mcp.json'),
    '.mcp.json',
    '.codex/config.toml',
    'opencode.json',
    '.kimi-code/mcp.json',
    user,
    '.claude/settings.json',
    '.claude/settings.local.json',
    join(homedir(), '.claude/settings.json'),
  ];
  let fallback: McpSource | undefined;
  for (const source of sources) {
    try {
      const found =
        typeof source === 'string'
          ? readMcpConfigFile(options.cwd ? resolve(options.cwd, source) : source)
          : source;
      if (!found) continue;
      if (namesMonomind(found.servers)) return await mcpSourceVerdict(found, options);
      if (!fallback && (Object.keys(found.servers).length > 0 || !isOptionalPlatformFile(source))) {
        fallback = found;
      }
    } catch {
      /* try next */
    }
  }
  if (fallback) return await mcpSourceVerdict(fallback, options);
  return {
    name: 'MCP Servers',
    status: 'warn',
    message: 'No MCP config found',
    fix: mcpAddHint(),
  };
}

function isOptionalPlatformFile(source: string | McpSource | undefined): boolean {
  return source === 'opencode.json' || source === '.codex/config.toml';
}

/**
 * i-312: start the configured monomind server and wait for its `initialize`
 * answer, so a registered-but-unstartable entry cannot report a pass.
 */
async function probeConfiguredMcpServer(
  entry: unknown,
  count: number,
  configPath: string,
  timeoutMs?: number,
): Promise<HealthCheck> {
  const { command, args, env, remote } = extractServerExec(entry);
  if (!command)
    return {
      name: 'MCP Servers',
      status: 'pass',
      message: `${count} servers (monomind configured; ${remote ? 'remote' : 'no stdio command'} in ${configPath} — not probed)`,
    };

  const commandLine = [command, ...args].join(' ');
  const { MCP_PROBE_TIMEOUT_MS, probeMcpServer } = await import('./doctor-mcp-probe.js');
  const budget = timeoutMs ?? MCP_PROBE_TIMEOUT_MS;
  const result = await probeMcpServer({
    command,
    args,
    env,
    timeoutMs: budget,
  });

  if (result.outcome === 'ok')
    return {
      name: 'MCP Servers',
      status: 'pass',
      message: `${count} servers (monomind answers initialize in ${result.elapsedMs}ms)`,
    };

  if (result.outcome === 'timeout')
    // Not a failure: a cold `npx` fetch of the server package takes far longer
    // than any budget doctor can spend. Say "unknown", not "broken".
    return {
      name: 'MCP Servers',
      status: 'warn',
      message: `monomind MCP server did not answer initialize within ${budget}ms — may still be fetching packages (cold npx)`,
      fix: `Run it once by hand to warm the cache, then re-run: ${commandLine}`,
    };

  const cause = result.stderr || `exited with code ${result.exitCode ?? 'unknown'}`;
  return {
    name: 'MCP Servers',
    status: 'fail',
    message: `monomind MCP server failed to start (${configPath}): ${cause}`,
    fix: `Run it by hand to confirm: ${commandLine}  # a pinned scoped package needs: npx -y --package=@monoes/monomindcli@<version> monomind mcp start`,
  };
}

/** AppleDouble sidecars (`._name`) under `.claude/`.
 *
 * macOS writes these whenever a file carrying extended attributes is copied to
 * a filesystem that cannot store them natively — exFAT, most USB/network
 * volumes. Harmless as data, but Claude Code discovers skills and commands by
 * reading `.claude/skills/` and `.claude/commands/`, and a stray
 * `._createorg.md` is registered as a real command: a garbage entry named
 * `mastermind:._createorg` appears in the roster, and its "content" is a binary
 * resource fork. They also reappear after any Finder copy, `cp`, or tar
 * extract, so a one-time delete does not hold.
 *
 * Reported here rather than swept silently, because deleting files under
 * `.claude/` should be something the operator sees. `doctor --fix` removes them.
 */
export async function checkAppleDoubleSidecars(cwd: string = process.cwd()): Promise<HealthCheck> {
  const name = 'AppleDouble Sidecars';
  const found = findAppleDoubleSidecars(cwd);
  if (found.length === 0) return { name, status: 'pass', message: 'None under .claude/' };
  const shown = found
    .slice(0, 3)
    .map((p) => p.replace(`${cwd}/`, ''))
    .join(', ');
  return {
    name,
    status: 'warn',
    message: `${found.length} AppleDouble file${found.length === 1 ? '' : 's'} under .claude/ (${shown}${found.length > 3 ? ', …' : ''}) — skills/commands dirs register these as real entries`,
    fix: 'monomind doctor --fix (or: find .claude -name "._*" -type f -delete)',
  };
}

/** Every `._*` file under the project's `.claude/` trees. Both the repo-root
 *  tree and the npm-shipped copy under packages/, since a sidecar in the latter
 *  ships to users. */
export function findAppleDoubleSidecars(cwd: string): string[] {
  const roots = [join(cwd, '.claude'), join(cwd, 'packages', '@monomind', 'cli', '.claude')];
  const out: string[] = [];
  const walk = (dir: string, depth = 0): void => {
    if (depth > 8) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(dir, e);
      let isDir: boolean;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) walk(full, depth + 1);
      else if (e.startsWith('._')) out.push(full);
    }
  };
  for (const r of roots) if (existsSync(r)) walk(r);
  return out;
}

/** Delete every AppleDouble sidecar found. Returns how many were removed. */
export function fixAppleDoubleSidecars(cwd: string): number {
  let removed = 0;
  for (const f of findAppleDoubleSidecars(cwd)) {
    try {
      rmSync(f, { force: true });
      removed++;
    } catch {
      /* best effort */
    }
  }
  return removed;
}

/** The session-start hook prints .agents/shared_instructions.md and cuts it
 *  here (.claude/helpers/handlers/session-restore-handler.cjs). */
export const SHARED_INSTRUCTIONS_CHAR_CAP = 1500;

export async function checkSharedInstructions(cwd = process.cwd()): Promise<HealthCheck> {
  const name = 'Shared Instructions';
  const file = join(cwd, '.agents', 'shared_instructions.md');
  if (!existsSync(file)) return { name, status: 'pass', message: 'No shared_instructions.md' };
  const length = readFileSync(file, 'utf-8').length;
  if (length <= SHARED_INSTRUCTIONS_CHAR_CAP)
    return { name, status: 'pass', message: `${length}/${SHARED_INSTRUCTIONS_CHAR_CAP} chars` };
  return {
    name,
    status: 'warn',
    message: `.agents/shared_instructions.md is ${length} chars; the session-start hook cuts it at ${SHARED_INSTRUCTIONS_CHAR_CAP}`,
    fix: `Shorten .agents/shared_instructions.md to ${SHARED_INSTRUCTIONS_CHAR_CAP} chars or fewer`,
  };
}
