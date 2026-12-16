/**
 * Whether what the hooks put in front of the model was then used, read from
 * this project's Claude Code session transcripts: the transcript already holds
 * both the injected line and the tool calls and replies that followed it, so
 * nothing extra is logged. Local and read-only; only counts leave this module.
 *
 * An item counts as used when it is acted on before the next prompt. That is a
 * lower bound (a hint can inform an answer without leaving a trace) and not a
 * cause (the model may have done the same unprompted).
 */

import { recentTranscripts } from './last-use.js';

export const USE_SOURCES = [
  'PICK agent',
  'PICK skill',
  'Second Brain excerpt',
  'Search hint',
  'Prompt top files',
  'Affected tests',
  'Edit impact',
] as const;
export type UseSource = (typeof USE_SOURCES)[number];

export interface InjectionUse {
  /** Transcripts that held at least one injected item. */
  sessions: number;
  items: { source: UseSource; injected: number; used: number }[];
}

interface Block {
  type?: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
}

interface Line {
  type?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  message?: { content?: unknown };
  attachment?: { type?: string; hookEvent?: string; content?: unknown };
}

/** What the model did after an injection: a tool call or a piece of its reply. */
interface Action {
  tool?: string;
  input?: Record<string, unknown>;
  text: string;
}

interface Item {
  source: UseSource;
  usedBy: (action: Action) => boolean;
}

/** Hook text of this transcript line that reached the model. */
function injectedText(line: Line): string {
  const a = line.attachment;
  if (line.type !== 'attachment' || !a) return '';
  if (a.type === 'hook_additional_context') {
    return Array.isArray(a.content) ? a.content.join('\n') : String(a.content ?? '');
  }
  // Plain stdout reaches the model on these two events only.
  const plain = a.hookEvent === 'SessionStart' || a.hookEvent === 'UserPromptSubmit';
  return a.type === 'hook_success' && plain && typeof a.content === 'string' ? a.content : '';
}

const isPrompt = (line: Line): boolean => {
  const content = line.message?.content;
  if (line.type !== 'user' || line.isMeta || line.isSidechain) return false;
  if (typeof content === 'string') return true;
  return Array.isArray(content) && !content.some((c: Block) => c?.type === 'tool_result');
};

const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'NotebookEdit']);

/** The action opens (or runs a command on) `file`, a path or a bare file name. */
function opens(action: Action, file: string): boolean {
  const { tool, input } = action;
  if (tool && FILE_TOOLS.has(tool)) {
    const target = String(input?.file_path ?? input?.notebook_path ?? '');
    return target === file || target.endsWith(`/${file}`);
  }
  return tool === 'Bash' && String(input?.command ?? '').includes(file);
}

const openedAny = (source: UseSource, files: string[]): Item[] =>
  files.length ? [{ source, usedBy: (a) => files.some((f) => opens(a, f)) }] : [];

const withoutLine = (ref: string) => ref.replace(/:\d+$/, '');

function pickItems(line: string): Item[] {
  const items: Item[] = [];
  const agent = /\bagent: (.+?)(?: · |$)/.exec(line)?.[1].trim();
  if (agent) {
    items.push({
      source: 'PICK agent',
      usedBy: (a) =>
        (a.tool === 'Agent' || a.tool === 'Task') &&
        String(a.input?.subagent_type ?? '').toLowerCase() === agent.toLowerCase(),
    });
  }
  const invoke = /\bskill: (.+?)(?: · |$)/.exec(line)?.[1].trim();
  if (invoke) {
    // `/name`, `Skill("name")`, or an Org skill's MCP call with the name quoted.
    const name = /"([^"]+)"/.exec(invoke)?.[1] ?? invoke.replace(/^\//, '');
    items.push({
      source: 'PICK skill',
      usedBy: (a) => {
        if (a.tool === 'Skill') return a.input?.skill === name;
        if (a.tool?.endsWith('org_skill_show')) return JSON.stringify(a.input).includes(name);
        if (a.tool === 'Bash')
          return String(a.input?.command ?? '').includes(`skills show ${name}`);
        return opens(a, `${name}/SKILL.md`);
      },
    });
  }
  return items;
}

const QUOTE_WORDS = 8;
const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** One excerpt of the knowledge block: `• [source · kind] section: … — text`. */
function excerptItem(line: string): Item[] {
  const bullet =
    /^\s*• \[([^\]]*)\](?: \[stale:[^\]]*\])?(?: section: .*? —)? (.*)$/.exec(line);
  if (!bullet) return [];
  const source = bullet[1].split(' · ')[0];
  const quote = words(bullet[2]);
  const runs: string[] = [];
  for (let i = 0; i + QUOTE_WORDS <= quote.length; i++) {
    runs.push(` ${quote.slice(i, i + QUOTE_WORDS).join(' ')} `);
  }
  if (runs.length === 0 && quote.length >= 4) runs.push(` ${quote.join(' ')} `);
  return [
    {
      source: 'Second Brain excerpt',
      usedBy: (a) => {
        if (a.text.includes(source)) return true;
        const said = ` ${words(a.text).join(' ')} `;
        return runs.some((r) => said.includes(r));
      },
    },
  ];
}

/** The items one injected text offers. */
function itemsIn(text: string): Item[] {
  const items: Item[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('[PICK] ')) items.push(...pickItems(line));
    else if (line.startsWith('[MONOGRAPH_HINT] ')) {
      // A "scope" hint counts files and names none.
      const ref = /(?: → | found at )(\S+)/.exec(line)?.[1];
      if (ref) items.push(...openedAny('Search hint', [withoutLine(ref)]));
    } else if (line.startsWith('[MONOGRAPH] ')) {
      const files = [...line.matchAll(/\] — (\S+)/g)].map((m) => withoutLine(m[1]));
      items.push(...openedAny('Prompt top files', files));
    } else if (line.startsWith('[MONOGRAPH_IMPACT] ')) {
      const names = line.split(' is depended on by: ')[1]?.split(', ') ?? [];
      items.push(...openedAny('Edit impact', names));
    } else if (line.startsWith('[AFFECTED_TESTS] ')) {
      const files: string[] = [];
      while (lines[i + 1]?.startsWith('  · ')) files.push(lines[++i].slice(4).trim());
      items.push(...openedAny('Affected tests', files));
    } else items.push(...excerptItem(line));
  }
  return items;
}

function actionsOf(line: Line): Action[] {
  const content = line.message?.content;
  if (line.type !== 'assistant' || !Array.isArray(content)) return [];
  return content.flatMap((c: Block): Action[] => {
    if (c?.type === 'text') return [{ text: c.text ?? '' }];
    if (c?.type !== 'tool_use') return [];
    return [{ tool: c.name, input: c.input, text: JSON.stringify(c.input ?? {}) }];
  });
}

export function injectionUse(projectDir: string): InjectionUse {
  const totals = new Map<UseSource, { injected: number; used: number }>();
  let sessions = 0;
  for (const { text } of recentTranscripts(projectDir)) {
    let pending: Item[] = [];
    let offered = false;
    for (const raw of text.split('\n')) {
      let line: Line;
      try {
        line = JSON.parse(raw);
      } catch {
        continue;
      }
      if (isPrompt(line)) pending = [];
      for (const item of itemsIn(injectedText(line))) {
        const total = totals.get(item.source) ?? { injected: 0, used: 0 };
        total.injected++;
        totals.set(item.source, total);
        pending.push(item);
        offered = true;
      }
      for (const action of actionsOf(line)) {
        pending = pending.filter((item) => {
          if (!item.usedBy(action)) return true;
          const total = totals.get(item.source);
          if (total) total.used++;
          return false;
        });
      }
    }
    if (offered) sessions++;
  }
  const items = USE_SOURCES.flatMap((source) => {
    const total = totals.get(source);
    return total ? [{ source, ...total }] : [];
  });
  return { sessions, items };
}
