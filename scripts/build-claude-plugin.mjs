#!/usr/bin/env node

/**
 * Generate the Claude-format `mastermind` plugin under `plugins/` and its marketplace.
 *
 * Layout (per https://code.claude.com/docs/en/plugins-reference):
 *   .claude-plugin/marketplace.json   (repo root: `marketplace add owner/repo` reads it there)
 *   plugins/mastermind/.claude-plugin/plugin.json
 *   plugins/mastermind/.mcp.json
 *   plugins/mastermind/hooks/hooks.json
 *   plugins/mastermind/helpers/...
 *   plugins/mastermind/skills/...
 *   plugins/mastermind/commands/...   (`mastermind/*.md` flattened to `*.md` so `/mastermind:*` names stay intact)
 *   plugins/mastermind/agents/*.md    (flattened so Claude Code's default plugin discovery finds them)
 *
 * Usage:
 *   node scripts/build-claude-plugin.mjs          write plugins/
 *   node scripts/build-claude-plugin.mjs --check  verify reproducibility + zero drift (exit 1 on drift)
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NO_NODE_BLOCKS,
  NO_NODE_QUIET,
  RESOLVE_NODE_ASSIGN,
} from '../packages/@monomind/cli/src/init/node-lookup.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_NAME = 'mastermind';
const MARKETPLACE_NAME = 'monomind';
const PLUGIN_DIR = `plugins/${PLUGIN_NAME}`;
const MARKETPLACE_JSON = '.claude-plugin/marketplace.json';
const PACKS_TS = 'packages/@monomind/cli/src/init/packs.ts';
const ASYNC_HOOKS_TS = 'packages/@monomind/cli/src/init/async-hooks.ts';
const MCP_SCOPED_PACKAGE = '@monoes/monomindcli';

const PLUGIN_DESCRIPTION =
  'Monomind Mastermind workflows, core agents, hooks, and MCP server (codebase knowledge graph, persistent memory, multi-agent coordination).';

const PLUGIN_KEYWORDS = [
  'monomind',
  'mastermind',
  'mcp',
  'knowledge-graph',
  'memory',
  'agents',
  'workflows',
];

const MCP_NPM_ENV = {
  npm_config_update_notifier: 'false',
  npm_config_allow_scripts: 'better-sqlite3',
  npm_config_fetch_retry_mintimeout: '100',
  npm_config_fetch_retry_maxtimeout: '1000',
};

const IGNORED_NAMES = new Set([
  '.DS_Store',
  'settings.local.json',
  'scheduled_tasks.lock',
  'skill-registry.json',
]);
const IGNORED_DIRS = new Set(['worktrees', 'checkpoints', 'node_modules', '.git']);
const HELPERS_EXCLUDE = new Set(['pre-commit', 'post-commit']);

function isIgnored(name) {
  return name.startsWith('._') || IGNORED_NAMES.has(name) || IGNORED_DIRS.has(name);
}

function collectFiles(dir, base = dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries.sort()) {
    if (isIgnored(name)) continue;
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) collectFiles(full, base, out);
    else
      out.push(
        full
          .slice(base.length + 1)
          .split('\\')
          .join('/'),
      );
  }
  return out;
}

function sourceClaudeFiles(root, { strict = false } = {}) {
  const base = join(root, '.claude');
  let files = null;
  let reason = null;
  try {
    const out = execFileSync('git', ['ls-files', '-z', '--', '.claude'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const tracked = out
      .split('\0')
      .filter(Boolean)
      .map((p) => p.slice('.claude/'.length))
      .filter((rel) => existsSync(join(base, rel)));
    if (tracked.length > 0) files = tracked;
    else reason = 'git ls-files listed no tracked .claude/ files';
  } catch (err) {
    reason = `git ls-files failed: ${err.message}`;
  }
  if (!files) {
    if (strict) throw new Error(`${reason} (in ${root})`);
    files = collectFiles(base);
  }
  return [...new Set(files)].filter((rel) => !rel.split('/').some((seg) => isIgnored(seg))).sort();
}

function parseCorePack(root) {
  const src = readFileSync(join(root, PACKS_TS), 'utf8');
  const start = src.indexOf('export const CORE_PACK');
  if (start === -1) throw new Error(`CORE_PACK not found in ${PACKS_TS}`);
  const extract = (field) => {
    const idx = src.indexOf(`  ${field}: [`, start);
    if (idx === -1) throw new Error(`CORE_PACK.${field} not found in ${PACKS_TS}`);
    const end = src.indexOf('\n  ],', idx);
    const body = src.slice(idx, end);
    return [...body.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  };
  return {
    skills: extract('skills'),
    commands: extract('commands'),
    agents: extract('agents'),
  };
}

/** `init`'s list of async hooks, read from its source like CORE_PACK. */
function parseAsyncHooks(root) {
  const src = readFileSync(join(root, ASYNC_HOOKS_TS), 'utf8');
  const body = src.match(/export const ASYNC_HOOKS[^=]*= \[([^\]]*)\]/)?.[1];
  if (!body) throw new Error(`ASYNC_HOOKS not found in ${ASYNC_HOOKS_TS}`);
  return [...body.matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

/** Same matching as markAsyncHooks in ASYNC_HOOKS_TS. */
function markAsyncHooks(hooks, list) {
  for (const [event, groups] of Object.entries(hooks)) {
    for (const hook of groups.flatMap((g) => g.hooks)) {
      const [, file, sub] = hook.command.match(/([\w-]+\.cjs)"?'?\s*([\w-]*)/) ?? [];
      if (list.includes(`${event}:${sub || file}`)) hook.async = true;
    }
  }
}

function isCommandDoc(rel) {
  const segs = rel.split('/');
  const base = segs[segs.length - 1];
  return base === 'README.md' || base.startsWith('_') || segs.includes('references');
}

function isDeprecatedAgent(fullPath) {
  if (!fullPath.endsWith('.md')) return false;
  const fm = readFileSync(fullPath, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  return Boolean(fm && /^deprecated:\s*true\s*$/m.test(fm[1]));
}

/** Normalize documentation example literals in copied agent markdown to
 *  `<placeholder>` form so generated files never trigger secret scanners. */
function sanitizeAgentDocPlaceholders(content) {
  return content
    .replaceAll("'YOUR_SEARCH_API_KEY'", "'<YOUR_SEARCH_API_KEY>'")
    .replaceAll("'password123'", "'<test-password>'");
}

function matchesEntry(rel, entry) {
  return rel === entry || rel.startsWith(`${entry}/`);
}

function buildHooksJson(asyncHooks) {
  // As `init` writes them: find node outside PATH too; only the gates block without it.
  const run = (script, sub = '', { noNode = NO_NODE_QUIET, guard = '' } = {}) =>
    `sh -c '${guard}${RESOLVE_NODE_ASSIGN} ${noNode} ${sub === 'pre-bash' ? 'MONOMIND_HOOK_HOST=claude ' : ''}exec "$n" "$CLAUDE_PLUGIN_ROOT/helpers/${script}"${sub && ` ${sub}`}'`;
  const handler = (sub, options) => run('hook-handler.cjs', sub, options);
  const gate = (sub) => handler(sub, { noNode: NO_NODE_BLOCKS });
  const standalone = (file) => run(file);
  const capture = (sub) => run('handlers/capture-handler.cjs', sub);
  const cmd = (command, timeout) =>
    timeout === undefined ? { type: 'command', command } : { type: 'command', command, timeout };
  const kgGuard =
    'case "$MONOMIND_KG_NUDGE" in 1|[tT][rR][uU][eE]|[oO][nN]|[yY][eE][sS]) ;; *) exit 0;; esac; ' +
    '[ -z "$MONOMIND_ORG_ROLE$MONOMIND_ORG_NAME$MONOMIND_SDK_AGENT$MONOMIND_AGENT_EXEC" ] || exit 0;';

  const config = {
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [cmd(gate('pre-bash'), 5)] },
        { matcher: 'Write|Edit|MultiEdit|NotebookEdit', hooks: [cmd(gate('pre-write'), 5)] },
        { matcher: 'Task|Agent', hooks: [cmd(handler('pre-agent'), 3)] },
        { matcher: 'Grep|Glob', hooks: [cmd(handler('pre-search'), 4)] },
      ],
      PostToolUse: [
        { matcher: 'Write|Edit|MultiEdit', hooks: [cmd(handler('post-edit'), 10)] },
        { matcher: 'mcp__monomind__monograph_.*', hooks: [cmd(handler('post-graph-tool'), 2)] },
      ],
      UserPromptSubmit: [
        {
          hooks: [
            cmd(handler('route'), 12),
            cmd(standalone('monolean-tracker.cjs'), 3),
            cmd(standalone('mesh-inbox.cjs'), 3),
          ],
        },
      ],
      SessionStart: [
        {
          hooks: [
            cmd(handler('session-restore'), 15),
            cmd(standalone('mesh-title.cjs'), 3),
            cmd(standalone('monograph-freshen.cjs'), 5),
            cmd(standalone('control-start.cjs'), 5),
            cmd(standalone('monolean-activate.cjs'), 5),
          ],
        },
      ],
      SessionEnd: [{ hooks: [cmd(handler('session-end'), 10)] }],
      PreCompact: [
        {
          matcher: 'manual',
          hooks: [cmd(handler('compact-manual')), cmd(handler('session-end'), 5)],
        },
        { matcher: 'auto', hooks: [cmd(handler('compact-auto')), cmd(handler('session-end'), 6)] },
      ],
      SubagentStart: [
        {
          hooks: [cmd(capture('subagent-start'), 5), cmd(standalone('monolean-propagate.cjs'), 3)],
        },
      ],
      SubagentStop: [{ hooks: [cmd(handler('post-task'), 5), cmd(capture('subagent-stop'), 10)] }],
      Stop: [{ hooks: [cmd(handler('kg-distill', { guard: `${kgGuard} ` }), 5)] }],
    },
  };
  markAsyncHooks(config.hooks, asyncHooks);
  return config;
}

function normalizeRepoUrl(repo) {
  const raw = typeof repo === 'string' ? repo : (repo?.url ?? 'https://github.com/monoes/monomind');
  return raw.replace(/^git\+/, '').replace(/\.git$/, '');
}

function formatJson(obj) {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

/**
 * Plan every generated file as a Map of repo-relative path -> `{ file }` or string.
 */
export function planPlugin({ root = REPO_ROOT, strict = false } = {}) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const version = pkg.version;
  const author = pkg.author ?? { name: 'nokhodian' };
  const homepage = pkg.homepage ?? 'https://github.com/monoes/monomind#readme';
  const repository = normalizeRepoUrl(pkg.repository);
  const license = pkg.license ?? 'Apache-2.0';

  const core = parseCorePack(root);
  const claudeBase = join(root, '.claude');
  const files = sourceClaudeFiles(root, { strict });
  const wanted = new Map();

  // 1. Plugin manifest (.claude-plugin/plugin.json)
  wanted.set(
    `${PLUGIN_DIR}/.claude-plugin/plugin.json`,
    formatJson({
      name: PLUGIN_NAME,
      version,
      description: PLUGIN_DESCRIPTION,
      author,
      homepage,
      repository,
      license,
      keywords: PLUGIN_KEYWORDS,
      // hooks/hooks.json is loaded automatically; naming it here loads it twice.
      mcpServers: './.mcp.json',
    }),
  );

  // 2. Marketplace catalog
  wanted.set(
    MARKETPLACE_JSON,
    formatJson({
      name: MARKETPLACE_NAME,
      owner: author,
      metadata: {
        description: 'Official Monomind plugin marketplace for Claude Code.',
        version,
      },
      plugins: [
        {
          name: PLUGIN_NAME,
          source: `./${PLUGIN_DIR}`,
          description: PLUGIN_DESCRIPTION,
          version,
          author,
          homepage,
          repository,
          license,
          keywords: PLUGIN_KEYWORDS,
        },
      ],
    }),
  );

  // 3. MCP server config (.mcp.json)
  wanted.set(
    `${PLUGIN_DIR}/.mcp.json`,
    formatJson({
      mcpServers: {
        monomind: {
          command: 'npx',
          args: ['-y', `--package=${MCP_SCOPED_PACKAGE}@${version}`, 'monomind', 'mcp', 'start'],
          env: { ...MCP_NPM_ENV },
        },
      },
    }),
  );

  // 4. Hooks config (hooks/hooks.json)
  wanted.set(`${PLUGIN_DIR}/hooks/hooks.json`, formatJson(buildHooksJson(parseAsyncHooks(root))));

  // 5. Skills, commands, agents (core pack) + shipped helpers
  for (const rel of files) {
    if (rel.startsWith('skills/')) {
      const sub = rel.slice('skills/'.length);
      if (core.skills.some((entry) => matchesEntry(sub, entry))) {
        wanted.set(`${PLUGIN_DIR}/skills/${sub}`, { file: join(claudeBase, rel) });
      }
    } else if (rel.startsWith('commands/')) {
      const sub = rel.slice('commands/'.length);
      if (isCommandDoc(sub)) continue;
      if (core.commands.some((entry) => matchesEntry(sub, entry))) {
        // Flatten `mastermind/*.md` -> `*.md` so Claude Code's plugin namespace
        // (`mastermind`) exposes `/mastermind:<name>` without double-prefixing.
        const destSub = sub.startsWith(`${PLUGIN_NAME}/`)
          ? sub.slice(`${PLUGIN_NAME}/`.length)
          : sub;
        wanted.set(`${PLUGIN_DIR}/commands/${destSub}`, { file: join(claudeBase, rel) });
      }
    } else if (rel.startsWith('agents/')) {
      const sub = rel.slice('agents/'.length);
      const full = join(claudeBase, rel);
      if (isDeprecatedAgent(full)) continue;
      if (core.agents.some((entry) => matchesEntry(sub, entry))) {
        const isMd = full.endsWith('.md');
        // Flatten agent `.md` files directly under `agents/*.md` so Claude Code's
        // default plugin discovery (`claude plugin details`) picks them up.
        const dest = isMd ? `${PLUGIN_DIR}/agents/${basename(sub)}` : `${PLUGIN_DIR}/agents/${sub}`;
        if (isMd && wanted.has(dest)) {
          throw new Error(`Duplicate agent filename when flattening: ${dest} (from ${rel})`);
        }
        const entry = isMd
          ? sanitizeAgentDocPlaceholders(readFileSync(full, 'utf8'))
          : { file: full };
        wanted.set(dest, entry);
      }
    } else if (rel.startsWith('helpers/')) {
      const sub = rel.slice('helpers/'.length);
      if (HELPERS_EXCLUDE.has(sub)) continue;
      wanted.set(`${PLUGIN_DIR}/helpers/${sub}`, { file: join(claudeBase, rel) });
    }
  }

  return new Map([...wanted.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

const readBytes = (src) =>
  typeof src === 'object' && src.file ? readFileSync(src.file) : Buffer.from(src, 'utf8');

function staleFiles(outRoot, wanted) {
  // Only the generated plugin is owned; anything else under plugins/ is left alone.
  return collectFiles(join(outRoot, PLUGIN_DIR))
    .map((rel) => `${PLUGIN_DIR}/${rel}`)
    .filter((target) => !wanted.has(target))
    .sort();
}

export function writePlugin({ outRoot = REPO_ROOT, wanted }) {
  const written = [];
  for (const [target, src] of wanted) {
    const abs = join(outRoot, target);
    const data = readBytes(src);
    if (existsSync(abs) && readFileSync(abs).equals(data)) continue;
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, data);
    written.push(target);
  }
  const removed = staleFiles(outRoot, wanted);
  const pluginRoot = join(outRoot, PLUGIN_DIR);
  for (const target of removed) {
    const abs = join(outRoot, target);
    rmSync(abs, { force: true });
    for (
      let dir = dirname(abs);
      dir !== pluginRoot && dir.startsWith(pluginRoot);
      dir = dirname(dir)
    ) {
      try {
        rmdirSync(dir);
      } catch {
        break;
      }
    }
  }
  return { written, removed };
}

export function diffPlugin({ outRoot = REPO_ROOT, wanted }) {
  const missing = [];
  const diverged = [];
  for (const [target, src] of wanted) {
    const abs = join(outRoot, target);
    if (!existsSync(abs)) missing.push(target);
    else if (!readFileSync(abs).equals(readBytes(src))) diverged.push(target);
  }
  return { missing, diverged, stale: staleFiles(outRoot, wanted) };
}

function treeDigest(dir) {
  const hash = createHash('sha256');
  for (const rel of collectFiles(dir).sort()) {
    hash
      .update(rel)
      .update('\0')
      .update(readFileSync(join(dir, rel)))
      .update('\0');
  }
  return hash.digest('hex');
}

export function checkPlugin({ root = REPO_ROOT, strict = false } = {}) {
  const wanted = planPlugin({ root, strict });
  const a = mkdtempSync(join(tmpdir(), 'claude-plugin-a-'));
  const b = mkdtempSync(join(tmpdir(), 'claude-plugin-b-'));
  try {
    writePlugin({ outRoot: a, wanted });
    writePlugin({ outRoot: b, wanted });
    const reproducible = treeDigest(a) === treeDigest(b);
    const diff = diffPlugin({ outRoot: root, wanted });
    return { reproducible, diff, totalFiles: wanted.size };
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
}

function main() {
  const args = new Set(process.argv.slice(2));
  const isCheck = args.has('--check');
  const strict = args.has('--strict') || isCheck;

  if (isCheck) {
    const res = checkPlugin({ root: REPO_ROOT, strict });
    const problems = res.diff.missing.length + res.diff.diverged.length + res.diff.stale.length;
    if (!res.reproducible || problems > 0) {
      if (!res.reproducible) console.error('FAIL: plugin generation is not reproducible');
      if (res.diff.missing.length) console.error('Missing:', res.diff.missing.join(', '));
      if (res.diff.diverged.length) console.error('Diverged:', res.diff.diverged.join(', '));
      if (res.diff.stale.length) console.error('Stale:', res.diff.stale.join(', '));
      console.error('Run: node scripts/build-claude-plugin.mjs');
      process.exit(1);
    }
    console.log(`OK: plugins/ is up to date and reproducible (${res.totalFiles} files)`);
    return;
  }

  const wanted = planPlugin({ root: REPO_ROOT, strict });
  const { written, removed } = writePlugin({ outRoot: REPO_ROOT, wanted });
  console.log(
    `Built plugins/${PLUGIN_NAME} (${wanted.size} files; ${written.length} written, ${removed.length} removed)`,
  );
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
