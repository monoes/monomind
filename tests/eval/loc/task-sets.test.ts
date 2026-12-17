// The committed task sets of the localisation eval (#892): the harder set must
// match its spec, stay clear of the original 30 and not hand over the answer.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (f: string) => JSON.parse(readFileSync(join(HERE, f), 'utf8'));

type Task = {
  id: string;
  issue: number;
  fix: string;
  goldFiles: string[];
  goldFunctions: { file: string; name: string }[];
  prompt: string;
  promptTitle: string;
};

const easySpec = read('task-spec.json').tasks as { issue: number; fix: string }[];
const hardSpec = read('task-spec-hard.json') as {
  _comment: string;
  tasks: { issue: number; fix: string }[];
};
const hard = read('tasks-hard.json').tasks as Task[];

describe('hard task set', () => {
  it('has one prepared task per spec entry, in order', () => {
    expect(hard.map((t) => t.issue)).toEqual(hardSpec.tasks.map((t) => t.issue));
    expect(
      hard.every((t, i) => hardSpec.tasks[i].fix && t.fix.startsWith(hardSpec.tasks[i].fix)),
    ).toBe(true);
  });

  it('shares no issue with the original 30 and has no duplicate', () => {
    const easy = new Set(easySpec.map((t) => t.issue));
    expect(hard.filter((t) => easy.has(t.issue))).toEqual([]);
    expect(new Set(hard.map((t) => t.issue)).size).toBe(hard.length);
  });

  it('is harder: every task has 4 to 8 gold files, where the original 30 have 1 to 3', () => {
    const easy = (read('tasks.json').tasks as Task[]).map((t) => t.goldFiles.length);
    expect(Math.max(...easy)).toBeLessThanOrEqual(3);
    for (const t of hard) {
      expect(t.goldFiles.length, t.id).toBeGreaterThanOrEqual(4);
      expect(t.goldFiles.length, t.id).toBeLessThanOrEqual(8);
      expect(t.goldFunctions.length, t.id).toBeGreaterThan(0);
    }
  });

  it('keeps gold paths and links out of both prompts', () => {
    for (const t of hard)
      for (const text of [t.prompt, t.promptTitle]) {
        expect(text, t.id).toMatch(/ANSWER:/);
        expect(text, t.id).not.toMatch(/https?:\/\//);
        for (const f of t.goldFiles) {
          expect(text, `${t.id} ${f}`).not.toContain(f);
          expect(text, `${t.id} ${f}`).not.toContain(f.split('/').pop() as string);
        }
      }
  });

  it('records the licence reasoning and excludes the external datasets it checked', () => {
    for (const w of [
      'Apache-2.0',
      'Loc-Bench',
      'ContextBench',
      'SWE-Explore-Bench',
      'CC-BY-NC-ND-4.0',
    ])
      expect(hardSpec._comment).toContain(w);
  });
});
