/**
 * When this project last used each skill, command and agent, read from its
 * Claude Code session transcripts. Local, read-only; nothing is recorded.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Claude Code's session directory for a project. commands/init-workspace.ts has
 *  the same rule, but importing it here would pull the init command into doctor. */
export function sessionDir(projectDir: string): string {
  const config = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(config, 'projects', path.resolve(projectDir).replace(/[^A-Za-z0-9]/g, '-'));
}

const MAX_FILES = 200;
const MAX_BYTES = 128 * 1024 * 1024;

interface TranscriptLine {
  type?: string;
  timestamp?: string;
  message?: { content?: unknown };
}

function namesUsed(line: TranscriptLine): string[] {
  const content = line.message?.content;
  if (line.type === 'user' && typeof content === 'string') {
    const command = /<command-name>\/?([^<]+)<\/command-name>/.exec(content);
    return command ? [command[1].trim()] : [];
  }
  if (line.type !== 'assistant' || !Array.isArray(content)) return [];
  return content.flatMap((c) => {
    if (c?.type !== 'tool_use') return [];
    const name =
      c.name === 'Skill'
        ? c.input?.skill
        : c.name === 'Agent' || c.name === 'Task'
          ? c.input?.subagent_type
          : undefined;
    return typeof name === 'string' ? [name] : [];
  });
}

/** Text of the newest transcripts of `projectDir`, newest first, within the caps. */
export function* recentTranscripts(projectDir: string): Generator<{ text: string; mtime: number }> {
  const dir = sessionDir(projectDir);
  let files: { file: string; mtime: number; size: number }[];
  try {
    files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => {
        const file = path.join(dir, f);
        const stat = fs.statSync(file);
        return { file, mtime: stat.mtimeMs, size: stat.size };
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, MAX_FILES);
  } catch {
    return;
  }
  let read = 0;
  for (const { file, mtime, size } of files) {
    read += size;
    if (read > MAX_BYTES) break;
    try {
      yield { text: fs.readFileSync(file, 'utf-8'), mtime };
    } catch {
      /* gone or unreadable: skip it */
    }
  }
}

/** Name → epoch ms of its latest use, over the newest transcripts of `projectDir`. */
export function lastUseByName(projectDir: string): Map<string, number> {
  const used = new Map<string, number>();
  for (const { text, mtime } of recentTranscripts(projectDir)) {
    for (const raw of text.split('\n')) {
      if (!/"(Skill|Agent|Task)"|<command-name>/.test(raw)) continue;
      let line: TranscriptLine;
      try {
        line = JSON.parse(raw);
      } catch {
        continue;
      }
      const at = Date.parse(line.timestamp ?? '') || mtime;
      for (const name of namesUsed(line)) used.set(name, Math.max(used.get(name) ?? 0, at));
    }
  }
  return used;
}
