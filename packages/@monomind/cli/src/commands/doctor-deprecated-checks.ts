/**
 * Doctor — deprecated skills and commands check (`doctor -c deprecated`).
 * Split out of doctor-project-checks.ts to keep files under 500 lines.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { HealthCheck } from './doctor-env-checks.js';

/** Skill trees `init` writes into a project. */
const PROJECT_SKILL_TREES = [
  '.claude/skills',
  '.agents/skills',
  '.gemini/skills',
  '.kimi-code/skills',
];

/** Command trees `init` writes into a project. */
const PROJECT_COMMAND_TREES = [
  '.claude/commands',
  '.opencode/command',
  '.kimi-code/plugin/commands',
];

const DEPRECATED_DESC_RE = /^description:\s*["']?Deprecated:/m;

function frontmatterOf(text: string): string {
  return /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
}

/** Names of installed skills whose frontmatter description starts with
 *  "Deprecated:" — the marker a skill carries for one release before removal. */
export function findDeprecatedSkills(cwd: string): string[] {
  const names = new Set<string>();
  for (const tree of PROJECT_SKILL_TREES) {
    let dirs: string[];
    try {
      dirs = readdirSync(join(cwd, tree));
    } catch {
      continue;
    }
    for (const dir of dirs) {
      let text: string;
      try {
        text = readFileSync(join(cwd, tree, dir, 'SKILL.md'), 'utf8');
      } catch {
        continue;
      }
      const fm = frontmatterOf(text);
      // `.kimi-code/skills/<cat>-<name>/SKILL.md` with `type: flow` is a mirror
      // of a slash command (already counted by findDeprecatedCommands).
      if (tree === '.kimi-code/skills' && /^type:\s*flow\b/m.test(fm)) continue;
      if (DEPRECATED_DESC_RE.test(fm)) names.add(dir);
    }
  }
  return [...names].sort();
}

/** Walk a command tree for `.md` files (skipping READMEs, `_` includes, `references/`). */
function collectCommandFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth = 0): void => {
    if (depth > 6) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('._')) continue;
      if (entry.isDirectory()) {
        if (entry.name === 'references') continue;
        walk(join(dir, entry.name), depth + 1);
      } else if (
        entry.isFile() &&
        entry.name.endsWith('.md') &&
        entry.name.toLowerCase() !== 'readme.md' &&
        !entry.name.startsWith('_')
      ) {
        out.push(join(dir, entry.name));
      }
    }
  };
  walk(root);
  return out;
}

/** Names of installed slash commands whose frontmatter description starts with "Deprecated:". */
export function findDeprecatedCommands(cwd: string): string[] {
  const names = new Set<string>();
  for (const tree of PROJECT_COMMAND_TREES) {
    const root = join(cwd, tree);
    for (const file of collectCommandFiles(root)) {
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      const fm = frontmatterOf(text);
      if (!DEPRECATED_DESC_RE.test(fm)) continue;
      const nameMatch = /^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(fm);
      const id =
        nameMatch?.[1]?.trim() ||
        relative(root, file).replace(/\\/g, '/').replace(/\.md$/, '').replace(/\//g, ':');
      names.add(id);
    }
  }
  return [...names].sort();
}

function summarizeList(items: string[], limit = 6): string {
  if (items.length <= limit) return items.join(', ');
  return `${items.slice(0, limit).join(', ')} (+${items.length - limit} more)`;
}

export async function checkDeprecatedSkills(cwd = process.cwd()): Promise<HealthCheck> {
  const name = 'Deprecated Skills';
  const skills = findDeprecatedSkills(cwd);
  const commands = findDeprecatedCommands(cwd);
  if (skills.length === 0 && commands.length === 0) {
    return { name, status: 'pass', message: 'No deprecated skills or commands installed' };
  }
  const parts: string[] = [];
  if (skills.length > 0) {
    parts.push(
      `${skills.length} deprecated skill(s) installed, removed in a future release: ${summarizeList(skills)}`,
    );
  }
  if (commands.length > 0) {
    parts.push(
      `${commands.length} deprecated command(s) installed, removed in a future release: ${summarizeList(commands)}`,
    );
  }
  const fixParts: string[] = [];
  if (skills.length > 0) {
    fixParts.push(`delete deprecated skill dirs from ${PROJECT_SKILL_TREES.join(', ')}`);
  }
  if (commands.length > 0) {
    fixParts.push(
      `run \`monomind packs remove swarm\` or delete deprecated command files from ${PROJECT_COMMAND_TREES.join(', ')}`,
    );
  }
  return {
    name,
    status: 'warn',
    message: parts.join('; '),
    fix: `Stop relying on them and ${fixParts.join('; ')}`,
  };
}
