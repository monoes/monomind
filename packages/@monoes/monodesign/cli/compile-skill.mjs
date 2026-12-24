/**
 * Compile the monodesign skill from this package's sources into a directory.
 * Used by scripts/sync-skill.mjs (the repo's .claude trees) and by the monomind
 * CLI, whose `init` compiles it from the installed dependency.
 *
 * What it does:
 *   1. Compiles skill/SKILL.src.md → SKILL.md
 *      - {{scripts_path}}   → .claude/skills/monodesign/scripts
 *      - {{command_prefix}} → "/"  (the source text appends "monodesign"
 *        itself, e.g. `{{command_prefix}}monodesign audit` → `/monodesign audit`,
 *        matching the original engine semantics where the placeholder is the
 *        harness slash prefix, not the full command name)
 *      - {{command_hint}}   → command names from skill/scripts/command-metadata.json
 *      - {{model}} / {{config_file}} / {{ask_instruction}} / {{available_commands}}
 *        → Claude Code values (see PLACEHOLDERS below)
 *      - <claude>/<claude-code> conditional blocks: content kept, tags dropped;
 *        other known provider blocks (<codex>, <gemini>, …) are removed entirely
 *      - <!-- rule:… --> markers stripped
 *      - any leftover {{…}} placeholder is stripped with a warning
 *   2. Copies skill/reference/, skill/scripts/, skill/agents/ into the target
 *      (markdown gets the same placeholder pipeline; scripts are verbatim)
 *   3. Copies cli/engine/ → <target>/scripts/detector/ so detect.mjs and
 *      hook-lib.mjs resolve the detector via their first candidate path
 *   4. Writes skill/commands/*.md as top-level command stub files when that
 *      directory exists
 *   5. Only ever touches the files/dirs it manages (SKILL.md, reference/,
 *      scripts/, agents/, and the command stubs it copies) — other top-level
 *      files in the target are left alone
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_SRC = path.join(PKG_ROOT, 'skill');
const ENGINE_SRC = path.join(PKG_ROOT, 'cli', 'engine');

const SCRIPTS_PATH = '.claude/skills/monodesign/scripts';

const PLACEHOLDERS = {
  scripts_path: SCRIPTS_PATH,
  command_prefix: '/',
  model: 'Claude',
  config_file: 'CLAUDE.md',
  ask_instruction: 'STOP and call the AskUserQuestion tool to clarify.',
};

// Harness-conditional block tags recognized by the original engine. Blocks for
// ACTIVE_TAGS keep their content (tags dropped); the rest are removed.
const PROVIDER_BLOCK_TAGS = new Set([
  'agents', 'claude', 'claude-code', 'codex', 'cursor', 'gemini', 'github',
  'kiro', 'opencode', 'pi', 'qoder', 'rovo-dev', 'trae', 'trae-cn',
]);
const ACTIVE_TAGS = new Set(['claude', 'claude-code']);

// ─── markdown transforms ─────────────────────────────────────────────────────

function compileProviderBlocks(content) {
  const pattern = /(^|\r?\n)[ \t]*<([a-z][a-z0-9-]*)>[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*<\/\2>[ \t]*(?=\r?\n|$)/g;
  let didCompile = false;
  const compiled = content.replace(pattern, (match, prefix, tag, body) => {
    if (!PROVIDER_BLOCK_TAGS.has(tag)) return match;
    didCompile = true;
    return ACTIVE_TAGS.has(tag) ? `${prefix}${body}` : prefix;
  });
  return didCompile ? compiled.replace(/(?:\r?\n){3,}/g, '\n\n') : compiled;
}

function stripRuleMarkers(content) {
  return content.replace(/[ \t]*<!--\s*rule:[a-z0-9-]+\s*-->/g, '');
}

function loadCommandNames(warnings) {
  try {
    const raw = fs.readFileSync(path.join(SKILL_SRC, 'scripts', 'command-metadata.json'), 'utf-8');
    return Object.keys(JSON.parse(raw));
  } catch (err) {
    warnings.push(`could not read command-metadata.json (${err.message}); {{command_hint}} left empty`);
    return [];
  }
}

function transformMarkdown(content, sourceLabel, { commandNames, warnings }) {
  let out = compileProviderBlocks(content);
  out = stripRuleMarkers(out);
  out = out
    .replace(/\{\{command_hint\}\}/g, commandNames.join('|'))
    .replace(/\{\{available_commands\}\}/g, commandNames.map((n) => `/monodesign ${n}`).join(', '));
  for (const [key, value] of Object.entries(PLACEHOLDERS)) {
    out = out.replace(new RegExp(`\\{\\{${key}\\}\\}`, 'g'), value);
  }
  // Strip anything unresolved, but tell the operator about it.
  out = out.replace(/\{\{([a-z0-9_]+)\}\}/g, (_m, name) => {
    warnings.push(`${sourceLabel}: unknown placeholder {{${name}}} stripped`);
    return '';
  });
  return out;
}

// ─── file operations (dry-run aware) ─────────────────────────────────────────

function writeFileManaged(dest, content, { dryRun, log, rel }) {
  log(`write  ${rel(dest)}`);
  if (dryRun) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, content);
}

function copyTreeManaged(srcDir, destDir, ctx, { markdownTransform = false, merge = false } = {}) {
  const { dryRun, log, rel } = ctx;
  if (!fs.existsSync(srcDir)) return;
  log(`sync   ${path.relative(PKG_ROOT, srcDir)}/ → ${rel(destDir)}/${merge ? ' (merge)' : ''}`);
  if (!dryRun) {
    if (!merge) fs.rmSync(destDir, { recursive: true, force: true });
    fs.mkdirSync(destDir, { recursive: true });
  }
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.startsWith('._') || entry.name === '.DS_Store') continue; // exFAT junk
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeManaged(src, dest, ctx, { markdownTransform, merge });
      continue;
    }
    if (markdownTransform && entry.name.endsWith('.md')) {
      const content = transformMarkdown(fs.readFileSync(src, 'utf-8'), path.relative(PKG_ROOT, src), ctx);
      if (!dryRun) fs.writeFileSync(dest, content);
    } else if (!dryRun) {
      fs.copyFileSync(src, dest);
    }
  }
}

// ─── entry point ─────────────────────────────────────────────────────────────

/**
 * Write the compiled skill into `target`. Returns the warnings raised.
 * `rel` shortens paths in log lines.
 */
export function compileSkill(target, { dryRun = false, log = () => {}, rel = (p) => p } = {}) {
  const warnings = [];
  const ctx = { dryRun, log, rel, warnings, commandNames: loadCommandNames(warnings) };
  const compiledSkill = transformMarkdown(
    fs.readFileSync(path.join(SKILL_SRC, 'SKILL.src.md'), 'utf-8'),
    'skill/SKILL.src.md',
    ctx,
  );

  // (a) compiled SKILL.md
  writeFileManaged(path.join(target, 'SKILL.md'), compiledSkill, ctx);

  // (b) reference/, scripts/, agents/
  copyTreeManaged(path.join(SKILL_SRC, 'reference'), path.join(target, 'reference'), ctx, { markdownTransform: true });
  copyTreeManaged(path.join(SKILL_SRC, 'scripts'), path.join(target, 'scripts'), ctx);
  copyTreeManaged(path.join(SKILL_SRC, 'agents'), path.join(target, 'agents'), ctx, { markdownTransform: true });

  // (c) detector engine as a sibling of the deployed scripts, where
  // detect.mjs / hook-lib.mjs look first (<scripts>/detector/…)
  copyTreeManaged(ENGINE_SRC, path.join(target, 'scripts', 'detector'), ctx);

  // (c2) cli/lib helpers merged into scripts/lib — the engine's cli/main.mjs
  // and bin/commands import ../../lib/monodesign-config.mjs, which from the
  // deployed scripts/detector/ layout resolves to scripts/lib/ (upstream
  // ships its config lib the same way)
  copyTreeManaged(path.join(PKG_ROOT, 'cli', 'lib'), path.join(target, 'scripts', 'lib'), ctx, { merge: true });

  // (d) optional top-level command stubs
  const commandsDir = path.join(SKILL_SRC, 'commands');
  if (fs.existsSync(commandsDir)) {
    for (const entry of fs.readdirSync(commandsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name.startsWith('._')) continue;
      const content = transformMarkdown(
        fs.readFileSync(path.join(commandsDir, entry.name), 'utf-8'),
        `skill/commands/${entry.name}`,
        ctx,
      );
      writeFileManaged(path.join(target, entry.name), content, ctx);
    }
  }

  return warnings;
}
