#!/usr/bin/env node

/**
 * MCP tool / CLI command reference lint (GH #421).
 *
 * Shipped agent, skill and command markdown told models to call MCP tools that
 * the server never registered (`mcp__monomind__swarm_init`,
 * `mcp__monomind__memory_usage`, ...) and to run CLI commands that do not exist
 * (`npx monomind github pr-init`), and the guidance catalog that
 * guidance_capabilities / guidance_recommend return listed tool names nobody
 * registered. Every such reference costs the model a failed call.
 *
 * WHAT IT CHECKS
 * --------------
 *   1. Every `mcp__monomind__<name>` in the markdown of the `.claude` trees
 *      (root, the npm-shipped package tree, and the .agents / .gemini /
 *      .kimi-code platform trees) names a tool in the FULL MCP registry — every
 *      category the server can load, as advertised with MONOMIND_MCP_FULL=1.
 *      `mcp__monomind__<prefix>_*` passes when some tool starts with <prefix>_.
 *   2. Every tool and command in the guidance catalog (CAPABILITY_CATALOG)
 *      resolves: tools against the same registry, commands against the built
 *      CLI's command registry.
 *   3. Every `monomind <cmd> [<sub>]` in the code of agent definitions
 *      (`.claude/agents`, `packages/@monomind/cli/.claude/agents`) resolves to a
 *      real CLI command — the check lint-skills.mjs runs on skills and
 *      commands, extended to agents.
 *   4. Every tool call written as `mcp__monomind__X { ... }`, `X({ ... })` or
 *      `X { ... }` (X a registered tool) in the source trees (`.claude`,
 *      `packages/@monomind/cli/claude-overlay`) passes the arguments the tool's
 *      inputSchema declares: no key missing from `required` (skipped when a
 *      `...` placeholder stands for the rest), no key outside `properties`.
 *      A literal the lint cannot parse is skipped and counted.
 *
 * Tools and commands come from the BUILT CLI (packages/@monomind/cli/dist), so
 * build first: `pnpm -r run build`.
 *
 * Run:   node scripts/lint-tool-refs.mjs
 * Exit:  0 when everything resolves, 1 otherwise.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { extractCommandRefs, loadCliCommands, unresolvedReason } from './lint-skills.mjs';

const ROOT = process.cwd();
const CLI_DIST = 'packages/@monomind/cli/dist/src';

const MARKDOWN_TREES = [
  '.claude',
  'packages/@monomind/cli/.claude',
  '.agents',
  '.gemini',
  '.kimi-code',
];
const AGENT_TREES = ['.claude/agents', 'packages/@monomind/cli/.claude/agents'];
const ARG_TREES = ['.claude', 'packages/@monomind/cli/claude-overlay'];

/**
 * Load every category as a server started with MONOMIND_MCP_FULL=1 would: some
 * tool modules decide what to register when they are first imported.
 */
export async function loadEveryTool(registry) {
  const previous = process.env.MONOMIND_MCP_FULL;
  process.env.MONOMIND_MCP_FULL = '1';
  try {
    await registry.ensureAllLoaded();
  } finally {
    if (previous === undefined) delete process.env.MONOMIND_MCP_FULL;
    else process.env.MONOMIND_MCP_FULL = previous;
  }
}

/** Every tool the MCP server can register (all categories loaded): name -> inputSchema. */
export async function loadMcpToolSchemas(root = ROOT) {
  const modPath = join(root, CLI_DIST, 'mcp-client-registry.js');
  if (!existsSync(modPath)) {
    throw new Error(`${CLI_DIST}/mcp-client-registry.js is missing — build the CLI first`);
  }
  const registry = await import(pathToFileURL(modPath).href);
  await loadEveryTool(registry);
  return new Map([...registry.TOOL_REGISTRY].map(([name, tool]) => [name, tool.inputSchema]));
}

/** Every tool name the MCP server can register (all categories loaded). */
export async function loadMcpToolNames(root = ROOT) {
  return new Set((await loadMcpToolSchemas(root)).keys());
}

const MAX_LITERAL_CHARS = 4000;
const CLOSERS = { '{': '}', '[': ']', '(': ')' };

/**
 * Top-level keys of the object literal whose `{` is at `text[open]`.
 * Returns { keys, partial, end } — `partial` when a `...` placeholder or
 * spread stands for keys not written out — or null when the literal cannot
 * be parsed (unbalanced, too long, or a segment that is not `key: value`).
 */
export function parseLiteralKeys(text, open) {
  const stack = [];
  const segments = [];
  let seg = '';
  for (let i = open; i < text.length && i - open < MAX_LITERAL_CHARS; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c && (c === '`' || text[j] !== '\n')) {
        j += text[j] === '\\' ? 2 : 1;
      }
      if (text[j] !== c) return null;
      if (stack.length === 1) seg += text.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      i--;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const j = text.indexOf('*/', i + 2);
      if (j < 0) return null;
      i = j + 1;
      continue;
    }
    if (CLOSERS[c]) {
      stack.push(CLOSERS[c]);
      if (stack.length === 1) continue;
    } else if (c === '}' || c === ']' || c === ')') {
      if (stack.pop() !== c) return null;
      if (stack.length === 0) {
        segments.push(seg);
        return keysFromSegments(segments, i);
      }
    } else if (c === ',' && stack.length === 1) {
      segments.push(seg);
      seg = '';
      continue;
    }
    if (stack.length >= 1) seg += stack.length === 1 ? c : '';
  }
  return null;
}

function keysFromSegments(segments, end) {
  const keys = [];
  let partial = false;
  for (const raw of segments) {
    const s = raw.trim();
    if (!s) continue;
    if (s.startsWith('...') || s === '…') {
      partial = true;
      continue;
    }
    const m =
      s.match(/^(?:(["'])([^"']+)\1|([A-Za-z_$][\w$-]*))\s*:/) ?? s.match(/^([A-Za-z_$][\w$]*)$/);
    if (!m) return null;
    keys.push(m[2] ?? m[3] ?? m[1]);
  }
  if (keys.length === 0) partial = true;
  return { keys, partial, end };
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
}

/**
 * Every call written as `mcp__monomind__X { ... }`, `X({ ... })` or `X { ... }`
 * where X is a tool in `schemas`, with its parsed top-level keys. Calls whose
 * literal cannot be parsed come back with `keys: null`.
 */
export function extractToolCalls(text, schemas) {
  const names = [...schemas.keys()].sort((a, b) => b.length - a.length).map(escapeRe);
  if (names.length === 0) return [];
  const re = new RegExp(
    `(?<![A-Za-z0-9_-])(?:mcp__monomind__)?(${names.join('|')})(?![A-Za-z0-9_-])[ \\t]*\\(?[ \\t]*\\{`,
    'g',
  );
  const calls = [];
  for (const m of text.matchAll(re)) {
    const open = m.index + m[0].length - 1;
    const parsed = parseLiteralKeys(text, open);
    calls.push({
      name: m[1],
      line: text.slice(0, m.index).split('\n').length,
      keys: parsed ? parsed.keys : null,
      partial: parsed ? parsed.partial : false,
    });
  }
  return calls;
}

/** Problems with one call's keys against the tool's inputSchema. */
export function checkToolCall(call, schema) {
  const problems = [];
  if (!call.keys || !schema) return problems;
  const props = schema.properties ?? {};
  const open = !schema.properties || schema.additionalProperties === true;
  if (!call.partial) {
    for (const key of schema.required ?? [])
      if (!call.keys.includes(key)) problems.push(`missing required argument '${key}'`);
  }
  if (!open) {
    for (const key of call.keys)
      if (!Object.hasOwn(props, key))
        problems.push(
          `unknown argument '${key}' (schema has: ${Object.keys(props).join(', ') || 'none'})`,
        );
  }
  return problems;
}

/** Does `name` (possibly a `prefix_*` wildcard) resolve in `tools`? */
export function toolResolves(name, tools) {
  if (name.endsWith('_*')) {
    const prefix = name.slice(0, -1);
    return [...tools].some((t) => t.startsWith(prefix));
  }
  return tools.has(name);
}

/** Every `mcp__monomind__<name>` in `text`, with its line number. */
export function extractToolRefs(text) {
  const refs = [];
  for (const m of text.matchAll(/mcp__monomind__([A-Za-z0-9_-]*[A-Za-z0-9](?:_\*)?)/g)) {
    refs.push({ name: m[1], line: text.slice(0, m.index).split('\n').length });
  }
  return refs;
}

function walkMarkdown(dir, out = []) {
  const abs = join(ROOT, dir);
  if (!existsSync(abs)) return out;
  for (const entry of readdirSync(abs)) {
    if (entry === 'node_modules' || entry === 'worktrees') continue;
    const rel = `${dir}/${entry}`;
    if (statSync(join(ROOT, rel)).isDirectory()) walkMarkdown(rel, out);
    else if (entry.endsWith('.md')) out.push(rel);
  }
  return out;
}

async function main() {
  let schemas;
  let tools;
  let cli;
  let catalog;
  try {
    schemas = await loadMcpToolSchemas();
    tools = new Set(schemas.keys());
    cli = await loadCliCommands();
    catalog = (
      await import(pathToFileURL(join(ROOT, CLI_DIST, 'mcp-tools/guidance-catalog.js')).href)
    ).CAPABILITY_CATALOG;
  } catch (err) {
    console.error(`❌ ${err.message}`);
    return 1;
  }
  const errors = [];

  // 1. MCP tool references in markdown.
  const files = [...new Set(MARKDOWN_TREES.flatMap((t) => walkMarkdown(t)))];
  let toolRefs = 0;
  for (const file of files) {
    for (const ref of extractToolRefs(readFileSync(join(ROOT, file), 'utf8'))) {
      toolRefs++;
      if (!toolResolves(ref.name, tools))
        errors.push(`${file}:${ref.line}: unknown MCP tool mcp__monomind__${ref.name}`);
    }
  }

  // 2. Guidance catalog.
  for (const [area, cap] of Object.entries(catalog)) {
    for (const tool of cap.tools)
      if (!toolResolves(tool, tools))
        errors.push(`guidance-catalog.ts [${area}]: unknown MCP tool ${tool}`);
    for (const command of cap.commands) {
      const [ref] = extractCommandRefs(`\`monomind ${command}\``);
      const reason = unresolvedReason(ref, cli);
      if (reason) errors.push(`guidance-catalog.ts [${area}]: command '${command}' — ${reason}`);
    }
  }

  // 3. CLI references in agent definitions.
  let cliRefs = 0;
  for (const file of AGENT_TREES.flatMap((t) => walkMarkdown(t))) {
    for (const ref of extractCommandRefs(readFileSync(join(ROOT, file), 'utf8'))) {
      cliRefs++;
      const reason = unresolvedReason(ref, cli);
      if (reason) errors.push(`${file}: '${ref.text}' — ${reason}`);
    }
  }

  // 4. Tool-call arguments in the source trees (the derived trees are copies).
  let calls = 0;
  let unparseable = 0;
  for (const file of ARG_TREES.flatMap((t) => walkMarkdown(t))) {
    for (const call of extractToolCalls(readFileSync(join(ROOT, file), 'utf8'), schemas)) {
      calls++;
      if (!call.keys) {
        unparseable++;
        continue;
      }
      for (const problem of checkToolCall(call, schemas.get(call.name)))
        errors.push(`${file}:${call.line}: ${call.name} — ${problem}`);
    }
  }

  if (errors.length) {
    console.error(`❌ Tool/command reference lint: ${errors.length} error(s)`);
    for (const e of errors) console.error(`  ${e}`);
    console.error(
      `  MCP tools must be registered by the server (${relative(ROOT, join(ROOT, CLI_DIST))}/mcp-client-registry.js); commands must exist in the built CLI.`,
    );
    return 1;
  }
  console.log(
    `✓ Tool/command reference lint passed — ${toolRefs} MCP tool reference(s) in ${files.length} file(s), ${cliRefs} agent CLI reference(s), ${calls} tool call(s) with schema-valid arguments (${unparseable} unparseable, skipped), guidance catalog clean`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main());
}
