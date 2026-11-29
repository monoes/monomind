// Reference checks used by scripts/lint-skills.mjs (split out to keep that file
// under 500 lines):
//
//   (a) relative `.md` links in the root `.claude` tree resolve to a file;
//   (b) `/ns:name` slash-command references resolve to a command file
//       (`.claude/commands/<ns>/<name>.md`);
//   (c) every `--flag` / `-f` on a `monomind <cmd> [<sub>…]` line in code is an
//       option of that command chain or a global option. The CLI parser runs
//       with `allowUnknownFlags: true`, so a wrong flag in a documented example
//       is silently ignored and the command does something else.
//
// (a) and (b) are pure file checks; (c) needs the built CLI registry.

import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** `content` with fenced code blocks and inline code spans removed. */
function proseOnly(content) {
  return content
    .replace(/^([ \t]*)(```|~~~)[^\n]*\n[\s\S]*?^[ \t]*\2[ \t]*$/gm, '')
    .replace(/`[^`\n]+`/g, '');
}

// ── (a) relative .md links ────────────────────────────────────────────────

/** Relative `.md` link targets in the prose of `content` (no URLs, no anchors-only). */
export function relativeMdLinks(content) {
  const out = [];
  for (const m of proseOnly(content).matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = m[1].replace(/[#?].*$/, '');
    if (!target.endsWith('.md')) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('/')) continue;
    if (/[<>{}$*]/.test(target)) continue; // placeholder, not a link
    out.push(target);
  }
  return out;
}

/** Link targets in `content` (a file at `file`) that do not exist. */
export function brokenMdLinks(content, file) {
  return relativeMdLinks(content).filter((t) => {
    let decoded = t;
    try {
      decoded = decodeURIComponent(t);
    } catch {
      /* keep raw */
    }
    return !existsSync(resolve(dirname(file), decoded));
  });
}

// ── (b) /ns:name slash commands ───────────────────────────────────────────

/** Namespaces (sub-directories of `.claude/commands`) and their `ns:name` commands. */
export function loadSlashCommands(commandsDir) {
  const namespaces = new Set();
  const commands = new Set();
  if (!existsSync(commandsDir)) return { namespaces, commands };
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        const ns = prefix ? `${prefix}:${entry}` : entry;
        namespaces.add(ns);
        walk(full, ns);
      } else if (entry.endsWith('.md') && prefix) {
        commands.add(`${prefix}:${entry.slice(0, -3)}`);
      }
    }
  };
  walk(commandsDir, '');
  return { namespaces, commands };
}

/** `ns:name` of every `/ns:name` reference in `content` (prose and code). */
export function slashCommandRefs(content) {
  const out = [];
  for (const m of content.matchAll(/(?<![\w./:<-])\/([a-z][a-z0-9-]*):([a-z][a-z0-9_-]*)/g)) {
    out.push({ ns: m[1], name: `${m[1]}:${m[2]}` });
  }
  return out;
}

/** Why `ref` is not a slash command, or null. Only namespaces that exist as a
 *  `.claude/commands/<ns>/` directory are checked, so `/doc-count:x`
 *  markers and other colon paths are not mistaken for commands. */
export function unresolvedSlash(ref, known) {
  if (!known.namespaces.has(ref.ns)) return null;
  if (known.commands.has(ref.name)) return null;
  return `/${ref.name} is not a command (no .claude/commands/${ref.name.replace(/:/g, '/')}.md)`;
}

// ── (c) CLI flags ─────────────────────────────────────────────────────────

/** Flag names a command node accepts: `--name` and `-s` spellings. */
function optionNames(cmd) {
  const names = new Set();
  const booleans = new Set();
  for (const o of cmd.options ?? []) {
    names.add(`--${o.name}`);
    if (o.short) names.add(`-${o.short}`);
    if (o.type === 'boolean') booleans.add(o.name);
  }
  return { names, booleans };
}

function toNode(cmd) {
  const { names, booleans } = optionNames(cmd);
  const subs = new Map();
  for (const sub of cmd.subcommands ?? []) {
    const node = toNode(sub);
    for (const n of [sub.name, ...(sub.aliases ?? [])]) subs.set(n, node);
  }
  return { names, booleans, subs };
}

/**
 * Option tree of the built CLI: command name/alias → node
 * `{ names, booleans, subs }`, plus the global options. Returns null
 * when the CLI is not built, so the caller can skip this check with a message.
 */
export async function loadCliOptionTree(root) {
  const commandsPath = join(root, 'packages/@monomind/cli/dist/src/commands/index.js');
  const parserPath = join(root, 'packages/@monomind/cli/dist/src/parser.js');
  if (!existsSync(commandsPath) || !existsSync(parserPath)) return null;
  const registry = await import(pathToFileURL(commandsPath).href);
  const { CommandParser } = await import(pathToFileURL(parserPath).href);
  const commands = new Map();
  for (const cmd of await registry.loadAllCommands()) {
    const node = toNode(cmd);
    for (const n of [cmd.name, ...(cmd.aliases ?? [])]) commands.set(n, node);
  }
  const globals = toNode({ options: new CommandParser().getGlobalOptions() });
  return { commands, globals };
}

// Commands that hand their arguments to another program's parser, so the
// CLI's own option list says nothing about which flags are valid:
// `browse` (monobrowse) and `monograph` (the graph CLI) declare no options and
// forward argv.
export const PASSTHROUGH_COMMANDS = new Set(['browse', 'monograph', 'kg']);

/** Shell words of one command line, stopping at an operator or comment. */
function shellWords(line) {
  const words = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      has = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (has || cur) words.push(cur);
      cur = '';
      has = false;
      continue;
    }
    if ('|;&`)'.includes(c) || (c === '#' && !cur && !has)) break;
    cur += c;
  }
  if (has || cur) words.push(cur);
  const redirect = words.findIndex((w) => /^\d?>{1,2}/.test(w));
  return redirect === -1 ? words : words.slice(0, redirect);
}

/**
 * Unknown flags on one command line. `line` starts at `monomind` (or
 * `monomind@tag`). Returns `{ chain, unknown: string[] }`, or null when the
 * line is not checkable (unknown command or a passthrough command).
 */
export function unknownFlagsOnLine(line, tree) {
  const words = shellWords(line).slice(1); // drop `monomind[@tag]`
  const top = tree.commands.get(words[0]);
  if (!top || PASSTHROUGH_COMMANDS.has(words[0])) return null;
  const chain = [words[0]];
  const scope = [top];
  let i = 1;
  for (; i < words.length && scope.length < 4; i++) {
    const node = scope[scope.length - 1];
    const next = node.subs.get(words[i]);
    // `monomind org <cmd> --json`: the subcommand is a placeholder.
    if (!next && node.subs.size > 0 && /[<>[\]{}$]/.test(words[i])) return null;
    if (!next) break;
    chain.push(words[i]);
    scope.push(next);
  }
  // Same scope as the parser: the subcommand chain, the top-level command
  // only when no subcommand was resolved.
  // A command that declares no options still gets the global ones checked:
  // nothing else reaches it (`agent metrics --period 7d` was ignored).
  const active = scope.length > 1 ? scope.slice(1) : scope;
  const names = new Set(tree.globals.names);
  const booleans = new Set(tree.globals.booleans);
  for (const n of active) {
    for (const x of n.names) names.add(x);
    for (const x of n.booleans) booleans.add(x);
  }
  const unknown = [];
  for (; i < words.length; i++) {
    const w = words[i];
    if (w === '--') break;
    if (!w.startsWith('-') || w === '-' || /^-\d/.test(w)) continue;
    if (/[<>[\]{}*…]|\.\.\./.test(w)) continue; // placeholder like --<flag>
    const flag = w.replace(/=.*$/, '');
    if (!/^--?[A-Za-z][\w-]*$/.test(flag)) continue;
    if (names.has(flag)) continue;
    if (flag.startsWith('--no-') && booleans.has(flag.slice(5))) continue;
    if (/^-[A-Za-z]{2,}$/.test(flag) && [...flag.slice(1)].every((c) => names.has(`-${c}`)))
      continue; // combined short flags
    unknown.push(flag);
  }
  return { chain, unknown };
}
