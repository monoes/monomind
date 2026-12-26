/**
 * What a session is charged before and while it works, by source and host:
 * instruction files, skill/command/agent listings, MCP tool schemas, hook text
 * and memory. Sizes are estimates (bytes / 4); only files and configuration in
 * the project and the user's home are read.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { claudeConfigScopes } from '../commands/doctor-project-checks.js';
import { measureListing } from '../init/listing-size.js';
import { getAllMCPTools } from '../mcp-client.js';
import { isAdvertisedUnder } from '../mcp-client-roster.js';
import { type HookRun, runContextHooks } from './hook-text.js';
import { sessionDir } from './last-use.js';
import { type InjectionUse, injectionUse } from './use.js';

export const CONTEXT_HOSTS = ['claude', 'codex', 'gemini', 'opencode', 'kimi'] as const;
export type ContextHost = (typeof CONTEXT_HOSTS)[number];
export const CONTEXT_SOURCES = [
  'instructions',
  'listings',
  'mcpSchemas',
  'hookText',
  'memory',
] as const;
export type ContextSource = (typeof CONTEXT_SOURCES)[number];

export interface SourceSize {
  /** Charged once, when the session starts. */
  tokens: number;
  /** Charged again with every prompt. */
  perPrompt: number;
  items: { name: string; tokens: number }[];
  /** Set when the number is missing or partial, and why. */
  note?: string;
}

export interface HostReport {
  host: ContextHost;
  sources: Record<ContextSource, SourceSize>;
  sessionStartTokens: number;
  perPromptTokens: number;
  /** Session start plus `prompts` prompts. */
  sessionTokens: number;
}

export interface ContextReport {
  projectDir: string;
  prompts: number;
  hosts: HostReport[];
  /** Whether injected items were used (Claude Code transcripts; absent without user files). */
  use?: InjectionUse;
}

export interface ContextReportOptions {
  projectDir: string;
  hosts?: readonly ContextHost[];
  prompts?: number;
  /** Also count the user-level files under the home directory. */
  user?: boolean;
  /** Run the SessionStart and UserPromptSubmit hooks to measure their text. */
  runHooks?: boolean;
}

export const estimateTokens = (text: string): number =>
  Math.ceil(Buffer.byteLength(text, 'utf-8') / 4);

const read = (file: string): string | undefined => {
  try {
    return fs.readFileSync(file, 'utf-8');
  } catch {
    return undefined;
  }
};

function sizeOf(items: SourceSize['items'], note?: string, perPrompt = 0): SourceSize {
  return {
    tokens: items.reduce((n, i) => n + i.tokens, 0),
    perPrompt,
    items,
    ...(note ? { note } : {}),
  };
}

function markdownIn(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.md'))
      .sort()
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

/** `@path` imports of a CLAUDE.md, outside code spans and fences. */
function imports(text: string, from: string, home: string): string[] {
  const prose = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  return [...prose.matchAll(/(?:^|\s)@((?:~\/)?[\w./-]+)/g)].map(([, ref]) =>
    ref.startsWith('~/') ? path.join(home, ref.slice(2)) : path.resolve(path.dirname(from), ref),
  );
}

interface Layout {
  instructions: string[];
  userInstructions: string[];
  /** `[dir, command folder, agent folder]` holding a `skills/` listing. */
  listings: [string, string?, string?][];
  userListings: string[];
  mcpFile: string;
  /** A host is reported when one of these exists. */
  markers: string[];
}

function layout(host: ContextHost, dir: string, home: string): Layout {
  const at = (...p: string[]) => path.join(dir, ...p);
  const claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const codexHome = process.env.CODEX_HOME || path.join(home, '.codex');
  switch (host) {
    case 'claude':
      return {
        instructions: [
          at('CLAUDE.md'),
          at('.claude', 'CLAUDE.md'),
          at('CLAUDE.local.md'),
          // A rule with `paths:` frontmatter loads only when a matching file is read.
          ...markdownIn(at('.claude', 'rules')).filter(
            (f) => !/^---\n[\s\S]*?\bpaths:[\s\S]*?\n---/.test(read(f) ?? ''),
          ),
        ],
        userInstructions: [path.join(claudeHome, 'CLAUDE.md')],
        listings: [[at('.claude')]],
        userListings: [claudeHome],
        mcpFile: at('.mcp.json'),
        markers: [at('.claude'), at('CLAUDE.md')],
      };
    case 'codex':
      return {
        instructions: [at('AGENTS.md')],
        userInstructions: [path.join(codexHome, 'AGENTS.md')],
        listings: [[at('.agents')]],
        userListings: [codexHome],
        mcpFile: at('.codex', 'config.toml'),
        markers: [at('.codex'), at('AGENTS.md')],
      };
    case 'gemini':
      return {
        instructions: [
          at('GEMINI.md'),
          ...markdownIn(at('.agents', 'rules')),
          ...markdownIn(at('.gemini', 'rules')),
        ],
        userInstructions: [path.join(home, '.gemini', 'GEMINI.md')],
        listings: [[at('.gemini')]],
        userListings: [],
        mcpFile: at('.gemini', 'settings.json'),
        markers: [at('.gemini'), at('GEMINI.md')],
      };
    case 'opencode': {
      let listed: string[] = [];
      try {
        const config = JSON.parse(read(at('opencode.json')) ?? '{}');
        if (Array.isArray(config.instructions)) {
          listed = config.instructions
            .filter((f: unknown) => typeof f === 'string')
            .map((f: string) => at(f));
        }
      } catch {
        /* unreadable config: AGENTS.md is still loaded */
      }
      return {
        instructions: [at('AGENTS.md'), ...listed],
        userInstructions: [path.join(home, '.config', 'opencode', 'AGENTS.md')],
        listings: [[at('.opencode'), 'command', 'agent']],
        userListings: [],
        mcpFile: at('opencode.json'),
        markers: [at('opencode.json'), at('.opencode')],
      };
    }
    case 'kimi':
      return {
        instructions: [at('AGENTS.md')],
        userInstructions: [],
        listings: [[at('.kimi-code'), path.join('plugin', 'commands')]],
        userListings: [],
        mcpFile: at('.kimi-code', 'mcp.json'),
        markers: [at('.kimi-code')],
      };
  }
}

function instructionsSize(l: Layout, dir: string, home: string, user: boolean): SourceSize {
  const items: SourceSize['items'] = [];
  const seen = new Set<string>();
  const add = (file: string, depth: number) => {
    const resolved = path.resolve(file);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    const text = read(resolved);
    if (text === undefined) return;
    const inProject = resolved.startsWith(path.resolve(dir) + path.sep);
    const name = inProject ? path.relative(dir, resolved) : resolved.replace(home, '~');
    items.push({ name, tokens: estimateTokens(text) });
    if (depth < 5 && /CLAUDE[\w.]*\.md$/.test(file)) {
      for (const next of imports(text, resolved, home)) add(next, depth + 1);
    }
  };
  for (const file of [...l.instructions, ...(user ? l.userInstructions : [])]) add(file, 0);
  return sizeOf(items);
}

function listingsSize(l: Layout, user: boolean): SourceSize {
  const items: SourceSize['items'] = [];
  const measure = (label: string, dir: string, commands?: string, agents?: string) => {
    const size = measureListing(dir, { commands, agents });
    for (const kind of ['skill', 'command', 'agent'] as const) {
      const of = size.entries.filter((e) => e.kind === kind);
      if (of.length === 0) continue;
      const bytes = of.reduce((n, e) => n + e.chars, 0);
      items.push({ name: `${label}${of.length} ${kind}s`, tokens: Math.ceil(bytes / 4) });
    }
  };
  for (const [dir, commands, agents] of l.listings) measure('', dir, commands, agents);
  if (user) for (const dir of l.userListings) measure('user: ', dir);
  return sizeOf(items);
}

/** The env of the monomind server in this host's config, or undefined when it is not configured. */
function mcpEnv(
  host: ContextHost,
  file: string,
  user: boolean,
): Record<string, unknown> | undefined {
  const text = read(file);
  if (host === 'codex') {
    if (text && /^\[mcp_servers\.monomind\]/m.test(text)) {
      return Object.fromEntries(
        [...text.matchAll(/\b(MONO\w*MCP\w*)\s*=\s*"([^"]*)"/g)].map(([, k, v]) => [k, v]),
      );
    }
  } else if (text) {
    try {
      const config = JSON.parse(text);
      const server = (config.mcpServers ?? config.mcp)?.monomind;
      if (server) return server.env ?? server.environment ?? {};
    } catch {
      /* unreadable config counts as not configured */
    }
  }
  // `claude mcp add` keeps local and user servers in Claude Code's own config.
  if (host === 'claude' && user) {
    const scopes = claudeConfigScopes();
    if (scopes.local || scopes.user) return {};
  }
  return undefined;
}

async function mcpSize(env: Record<string, unknown> | undefined): Promise<SourceSize> {
  if (!env) return sizeOf([], 'monomind MCP server not configured');
  const advertised = (await getAllMCPTools()).filter((t) => isAdvertisedUnder(t.name, env));
  const items = advertised
    .map((t) => ({
      name: t.name,
      tokens: estimateTokens(
        JSON.stringify({ name: t.name, description: t.description, inputSchema: t.inputSchema }),
      ),
    }))
    .sort((a, b) => b.tokens - a.tokens);
  const wireTokens = advertised.reduce(
    (sum, t) =>
      sum +
      estimateTokens(
        JSON.stringify({
          name: t.name,
          ...(t.title ? { title: t.title } : {}),
          description: t.description,
          inputSchema: t.inputSchema,
          ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
          ...(t.annotations ? { annotations: t.annotations } : {}),
        }),
      ),
    0,
  );
  return sizeOf(
    items,
    `upper bound (~${wireTokens} wire tok incl. outputSchema/annotations): a host that defers MCP tools loads only their names`,
  );
}

/** Lines of hook output that carry recalled memory rather than instructions. */
function splitMemory(text: string): { memory: string; other: string } {
  const memory: string[] = [];
  const other: string[] = [];
  let inMemory = false;
  for (const line of text.split('\n')) {
    if (/^\[(SECOND_BRAIN|KNOWLEDGE|MEMORY)/.test(line)) inMemory = true;
    else if (line.trim() === '' || line.startsWith('[')) inMemory = false;
    (inMemory ? memory : other).push(line);
  }
  return { memory: memory.join('\n').trim(), other: other.join('\n').trim() };
}

function hookSizes(runs: HookRun[]): { hookText: SourceSize; memory: SourceSize } {
  const hook: SourceSize['items'] = [];
  const memory: SourceSize['items'] = [];
  let hookPerPrompt = 0;
  let memoryPerPrompt = 0;
  for (const run of runs) {
    const parts = splitMemory(run.text);
    const perPrompt = run.event === 'UserPromptSubmit';
    const perTool = run.event === 'PreToolUse';
    for (const [text, items] of [
      [parts.other, hook],
      [parts.memory, memory],
    ] as const) {
      const tokens = estimateTokens(text);
      if (tokens === 0) continue;
      items.push({
        name: `${run.event}: ${run.name}${perTool ? ' (per tool hit)' : ''}`,
        tokens: perPrompt || perTool ? 0 : tokens,
      });
      if (!perPrompt) continue;
      if (items === hook) hookPerPrompt += tokens;
      else memoryPerPrompt += tokens;
    }
  }
  const failed = runs.filter((r) => r.failed).map((r) => r.name);
  return {
    hookText: sizeOf(
      hook,
      failed.length ? `partial: failed to run: ${failed.join(', ')}` : undefined,
      hookPerPrompt,
    ),
    memory: sizeOf(memory, undefined, memoryPerPrompt),
  };
}

/** Claude Code loads the first 200 lines or 25 KB of the project's MEMORY.md. */
function autoMemory(dir: string): SourceSize['items'] {
  const text = read(path.join(sessionDir(dir), 'memory', 'MEMORY.md'));
  if (!text) return [];
  const loaded = text
    .split('\n')
    .slice(0, 200)
    .join('\n')
    .slice(0, 25 * 1024);
  return [{ name: 'auto memory MEMORY.md', tokens: estimateTokens(loaded) }];
}

export async function buildContextReport(options: ContextReportOptions): Promise<ContextReport> {
  const dir = path.resolve(options.projectDir);
  const home = os.homedir();
  const user = options.user !== false;
  const prompts = options.prompts ?? 10;
  const hosts =
    options.hosts ??
    CONTEXT_HOSTS.filter((h) => layout(h, dir, home).markers.some((m) => fs.existsSync(m)));
  const reports: HostReport[] = [];
  for (const host of hosts) {
    const l = layout(host, dir, home);
    let hookText = sizeOf(
      [],
      host === 'claude'
        ? 'not measured: add --run-hooks (runs the SessionStart and UserPromptSubmit hooks)'
        : 'not measured for this host',
    );
    let memory = sizeOf([]);
    if (host === 'claude') {
      if (options.runHooks) ({ hookText, memory } = hookSizes(runContextHooks(dir)));
      if (user) {
        memory = sizeOf([...autoMemory(dir), ...memory.items], memory.note, memory.perPrompt);
      }
    }
    const sources: Record<ContextSource, SourceSize> = {
      instructions: instructionsSize(l, dir, home, user),
      listings: listingsSize(l, user),
      mcpSchemas: await mcpSize(mcpEnv(host, l.mcpFile, user)),
      hookText,
      memory,
    };
    const all = Object.values(sources);
    const sessionStartTokens = all.reduce((n, s) => n + s.tokens, 0);
    const perPromptTokens = all.reduce((n, s) => n + s.perPrompt, 0);
    reports.push({
      host,
      sources,
      sessionStartTokens,
      perPromptTokens,
      sessionTokens: sessionStartTokens + prompts * perPromptTokens,
    });
  }
  const use = user && hosts.includes('claude') ? injectionUse(dir) : undefined;
  return { projectDir: dir, prompts, hosts: reports, ...(use ? { use } : {}) };
}
