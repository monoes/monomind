// Offline structure, schema, isolation, and dry-run validation for the new
// #723/#900 task sets: 36 harder localisation-and-change tasks (tasks-new/)
// and 36 memory tasks (24 requires-memory + 12 distractor in tasks-memory/).
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs helper without type declarations
import { estimatePlan, planRuns } from './lib.mjs';
// @ts-expect-error plain .mjs helper without type declarations
import { sliceId } from './real/slices.mjs';

const AB = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(join(AB, 'real/slices.json'), 'utf8')) as {
  slices: Record<string, { license: string; treeSha256?: string }>;
};

const loadDir = (dir: string) =>
  readdirSync(join(AB, dir))
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(AB, dir, f), 'utf8')));

const realTasks = loadDir('tasks-real');
const hardTasks = loadDir('tasks-hard');
const newTasks = loadDir('tasks-new');
const memTasks = loadDir('tasks-memory');

describe('new harder task set (tasks-new)', () => {
  it('has 36 uniquely named tasks distinct from real/hard sets across four large codebases', () => {
    expect(newTasks).toHaveLength(36);
    const allIds = new Set([...realTasks, ...hardTasks, ...newTasks].map((t) => t.id));
    expect(allIds.size).toBe(realTasks.length + hardTasks.length + newTasks.length);
    const repos = new Set(newTasks.map((t) => sliceId(t.fixture).replace(/-\d.*$/, '')));
    expect([...repos].sort()).toEqual(['core-js', 'lodash', 'prismjs', 'ramda']);
  });

  it('gives every task a pinned slice, hidden check, reference patch, and no file names in prompt', () => {
    for (const t of newTasks) {
      const sid = sliceId(t.fixture);
      expect(manifest.slices[sid], t.id).toBeDefined();
      expect(manifest.slices[sid].treeSha256, sid).toMatch(/^[0-9a-f]{64}$/);
      expect(existsSync(join(AB, t.check.overlay, 'check.mjs')), t.id).toBe(true);
      expect(existsSync(join(AB, 'real/reference', `${t.id}.patch`)), t.id).toBe(true);
      expect(t.prompt, t.id).not.toMatch(/check\.mjs|hidden check|overlay/i);
      const prose = t.prompt.replace(/\b(?:Prism|Array|String|Math|R)\.\w+(?:\.\w+)*/g, '');
      expect(prose, t.id).not.toMatch(/[\w-]+\.(?:m?js|cjs|json|ts|patch)\b/);
    }
  });
});

describe('memory + distractor task set (tasks-memory)', () => {
  it('has 24 requires-memory tasks and 12 distractor tasks with valid memory payloads', () => {
    expect(memTasks).toHaveLength(36);
    const reqMem = memTasks.filter((t) => t.tags.includes('requires-memory'));
    const dist = memTasks.filter((t) => t.tags.includes('distractor'));
    expect(reqMem).toHaveLength(24);
    expect(dist).toHaveLength(12);

    const fixtureText = readdirSync(join(AB, 'fixtures/mem-kit/src'))
      .map((f) => readFileSync(join(AB, 'fixtures/mem-kit/src', f), 'utf8'))
      .join('\n');

    for (const t of memTasks) {
      expect(t.fixture, t.id).toBe('fixtures/mem-kit');
      expect(existsSync(join(AB, t.check.overlay, 'check.mjs')), t.id).toBe(true);
      expect(existsSync(join(AB, 'real/reference', `${t.id}.patch`)), t.id).toBe(true);
      expect(t.memory?.documents?.length, t.id).toBeGreaterThan(0);
      expect(typeof t.memory?.core, t.id).toBe('string');
      expect(Buffer.byteLength(t.memory.core, 'utf8'), t.id).toBeLessThanOrEqual(2048);
      expect(typeof t.memory?.claudemd, t.id).toBe('string');
    }

    // Spot-check that org-specific facts are absent from the fixture source.
    for (const secret of [
      'X-Orchid-Attempt',
      'ERR_THROTTLE_ORCHID_88',
      'INV-FY27',
      'urn:orchid:auth:v4',
      '[MASKED:PII-V2]',
      'ORCHID-LEDGER-V2:',
      'HIT-STALE',
    ]) {
      expect(fixtureText).not.toContain(secret);
    }
  });

  it('never embeds task prompts or Scope lines inside seeded memory documents', () => {
    const words = (s: string) =>
      s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    for (const t of memTasks) {
      const promptNorm = words(t.prompt).join(' ');
      const promptWords = words(t.prompt);
      for (const d of t.memory.documents) {
        const docNorm = words(d.content).join(' ');
        expect(d.content, `${t.id} Scope line`).not.toMatch(/^Scope:/im);
        expect(docNorm, `${t.id} verbatim prompt`).not.toContain(promptNorm);
        // No 6-word consecutive verbatim span from the task prompt inside a seeded doc.
        for (let i = 0; i + 6 <= promptWords.length; i++) {
          const span = promptWords.slice(i, i + 6).join(' ');
          expect(docNorm, `${t.id} span "${span}"`).not.toContain(span);
        }
      }
    }
  });

  it('fits Step 6 (mem-off, mem-on, claudemd x 2 reps at $2/$10) inside the $55 budget cap', () => {
    const memArms = JSON.parse(readFileSync(join(AB, 'arms-memory.json'), 'utf8')).arms;
    const plan = planRuns({
      tasks: memTasks,
      arms: ['mem-off', 'mem-on', 'claudemd'],
      reps: 2,
      seed: 1,
    });
    const est = estimatePlan(plan, memArms, { inPerMtok: 2, outPerMtok: 10 });
    expect(est.totalUsd).toBeLessThanOrEqual(55);
  });

  it('dry-runs both tasks-new and tasks-memory without spending money or spawning agents', () => {
    for (const args of [
      [
        'tests/eval/ab/run.mjs',
        '--tasks',
        'tests/eval/ab/tasks-new',
        '--arms',
        'off,full',
        '--reps',
        '1',
      ],
      [
        'tests/eval/ab/run.mjs',
        '--arms-file',
        'tests/eval/ab/arms-memory.json',
        '--tasks',
        'tests/eval/ab/tasks-memory',
        '--arms',
        'mem-off,mem-on,claudemd',
        '--reps',
        '2',
      ],
    ]) {
      const p = spawnSync(process.execPath, args, { encoding: 'utf8' });
      expect(p.status, p.stderr).toBe(0);
      expect(p.stdout).toContain('DRY RUN: nothing spawned, $0 spent');
    }
  });
});
