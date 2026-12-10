/**
 * Prompt injection gate (#900): the hook puts an excerpt in front of the model
 * only when its relevance clears a calibrated floor. Questions no document
 * answers, off-topic ones and near misses in the corpus's own words, must get
 * nothing; what that costs the answerable questions is reported.
 *
 * Paths: the warm endpoint on the semantic path, the same endpoint with no
 * embedding model (keyword only), and the hook's keyword fallback when no
 * dashboard answers. The fake embedder by default; see
 * knowledge-retrieval-gate.test.ts for MONOMIND_RETRIEVAL_GATE_MODEL=real and
 * MONOMIND_RETRIEVAL_GATE_OUT (the per-prompt evidence used for calibration).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { publish, writeReport } from './retrieval-gate/gate.js';
import { withHook } from './retrieval-gate/hook-driver.js';
import {
  type Delivery,
  type Evidence,
  endpointEvidence,
  PROMPTS,
  type Prompt,
  viaEndpoint,
  viaFallback,
} from './retrieval-gate/injection.js';
import { DOCUMENTS, index, QUESTIONS, render } from './retrieval-gate/retrievers.js';
import {
  type GateStore,
  ingestText,
  REAL_MODEL,
  useMode,
  withStore,
} from './retrieval-gate/store.js';

vi.mock('../utils/transformers-loader.js', async (original) => {
  const actual = await original<typeof import('../utils/transformers-loader.js')>();
  if (process.env.MONOMIND_RETRIEVAL_GATE_MODEL === 'real') return actual;
  const { fakeTransformers } = await import('./retrieval-gate/fake-embedder.js');
  return { ...actual, loadTransformers: async () => fakeTransformers() };
});

type Path = 'semantic' | 'keyword' | 'fallback';
const PATHS: Path[] = ['semantic', 'keyword', 'fallback'];

const runs = {} as Record<Path, Delivery[]>;
const evidence = {} as Record<'semantic' | 'keyword', Map<string, Evidence[]>>;
/** The fallback's best chunk for every prompt, with its floor at 0. */
let fallbackEvidence: Delivery[] = [];

beforeAll(async () => {
  await withStore(async (store) => {
    await index(store, DOCUMENTS);
    evidence.semantic = await endpointEvidence();
    runs.semantic = await viaEndpoint(store, 'semantic');
    await useMode('keyword');
    evidence.keyword = await endpointEvidence();
    runs.keyword = await viaEndpoint(store, 'keyword');
  });
  await withStore(async (store) => {
    fallbackEvidence = await viaFallback(store, 0, 'fallback-all');
    runs.fallback = await viaFallback(store);
  });
}, 600_000);

const byId = new Map(PROMPTS.map((p) => [p.id, p]));
const promptOf = (d: Delivery): Prompt => byId.get(d.id) as Prompt;
const negative = (d: Delivery) => promptOf(d).kind !== 'answerable';
const correct = (d: Delivery) => promptOf(d).relevant.includes(d.injected[0] ?? '');
const pct = (n: number, of: number) => (of ? `${((100 * n) / of).toFixed(0)}%` : '-');
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(q * (s.length - 1))] : 0;
};

interface Summary {
  path: Path;
  unanswerable: number;
  nearMiss: number;
  answerable: number;
  correct: number;
  wrong: number;
  answerShown: number;
  tokensPerPrompt: number;
  p50Ms: number;
  p95Ms: number;
}

function summarise(path: Path): Summary {
  const all = runs[path];
  const answerable = all.filter((d) => !negative(d));
  const injected = (ds: Delivery[]) => ds.filter((d) => d.injected.length).length;
  return {
    path,
    unanswerable: injected(all.filter((d) => promptOf(d).kind === 'unanswerable')),
    nearMiss: injected(all.filter((d) => promptOf(d).kind === 'near-miss')),
    answerable: answerable.length,
    correct: answerable.filter(correct).length,
    wrong: answerable.filter((d) => d.injected.length && !correct(d)).length,
    answerShown: answerable.filter((d) => d.answerShown).length,
    tokensPerPrompt: all.reduce((n, d) => n + d.tokens, 0) / all.length,
    p50Ms: quantile(
      all.map((d) => d.ms),
      0.5,
    ),
    p95Ms: quantile(
      all.map((d) => d.ms),
      0.95,
    ),
  };
}

afterAll(() => {
  if (!runs.fallback) return;
  const counts = {
    unanswerable: PROMPTS.filter((p) => p.kind === 'unanswerable').length,
    nearMiss: PROMPTS.filter((p) => p.kind === 'near-miss').length,
  };
  const rows = PATHS.map(summarise);
  publish(`Prompt injection gate (${REAL_MODEL ? 'real model' : 'fake embedder'})`, [
    `${PROMPTS.length} prompts: ${rows[0].answerable} answerable, ${counts.unanswerable} off-topic ` +
      `unanswerable, ${counts.nearMiss} near misses; one session each.`,
    '',
    '| path | off-topic injected | near misses injected | answerable: right excerpt | wrong excerpt | answer shown | tokens / prompt | hook p50 / p95 ms |',
    '|---|---|---|---|---|---|---|---|',
    ...rows.map(
      (r) =>
        `| ${r.path} | ${r.unanswerable}/${counts.unanswerable} | ${r.nearMiss}/${counts.nearMiss} | ` +
        `${r.correct}/${r.answerable} (${pct(r.correct, r.answerable)}) | ${r.wrong} | ` +
        `${r.answerShown}/${r.answerable} | ${r.tokensPerPrompt.toFixed(1)} | ` +
        `${r.p50Ms.toFixed(0)} / ${r.p95Ms.toFixed(0)} |`,
    ),
  ]);
  writeReport('injection', {
    realModel: REAL_MODEL,
    summary: rows,
    prompts: PROMPTS.map((p) => ({
      id: p.id,
      kind: p.kind,
      split: p.split,
      relevant: p.relevant,
      delivered: Object.fromEntries(
        PATHS.map((path) => [path, runs[path].find((d) => d.id === p.id)]),
      ),
      evidence: {
        semantic: evidence.semantic?.get(p.id),
        keyword: evidence.keyword?.get(p.id),
        fallback: fallbackEvidence.find((d) => d.id === p.id),
      },
    })),
  });
});

/**
 * What each path keeps reaching with the fake embedder, a little under what it
 * measured when the floors were set; near misses may leak at most this many.
 * The semantic floor is calibrated on the real model's cosines, so its row is
 * only a regression bound here (doc/reports/knowledge-injection-floor-2026-12-09.md).
 */
const BOUNDS: Record<Path, { right: number; nearMiss: number }> = {
  semantic: { right: 2, nearMiss: 1 },
  keyword: { right: 3, nearMiss: 1 },
  fallback: { right: 7, nearMiss: 1 },
};

describe('prompt injection gate', () => {
  for (const path of PATHS) {
    it(`injects nothing for an off-topic question (${path})`, () => {
      const leaked = runs[path].filter(
        (d) => promptOf(d).kind === 'unanswerable' && d.injected.length,
      );
      expect(leaked.map((d) => `${d.id} -> ${d.injected.join(',')}`)).toEqual([]);
    });

    // reason: the semantic bounds are fake-embedder numbers; the real model only reports its own
    it.skipIf(REAL_MODEL && path === 'semantic')(
      `stays within its bounds on near misses and answerable questions (${path})`,
      () => {
        const s = summarise(path);
        expect(s.nearMiss).toBeLessThanOrEqual(BOUNDS[path].nearMiss);
        expect(s.correct).toBeGreaterThanOrEqual(BOUNDS[path].right);
        expect(s.wrong).toBe(0);
      },
    );
  }
});

describe('what the hook does with hits that clear the floor', () => {
  const ANSWERED = QUESTIONS.find((q) => q.id === 'q-shared') as (typeof QUESTIONS)[number];
  const logged = (root: string) =>
    fs
      .readFileSync(path.join(root, '.monomind', 'metrics', 'second-brain.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const conf = (root: string, value: object) =>
    fs.writeFileSync(path.join(root, '.monomind', 'second-brain.json'), JSON.stringify(value));
  const injects = (out: string) => /\[SECOND BRAIN\] \d+ relevant excerpt/.test(out);
  /** Submits again while the hook gave up waiting for a starved server. A
   *  timed-out attempt records nothing as shown, so the session is reusable. */
  const ask = async (
    store: GateStore,
    submit: (text: string, session: string) => Promise<string>,
    text: string,
    session: string,
  ) => {
    let out = '';
    for (let attempt = 0; attempt < 20; attempt++) {
      out = await submit(text, session);
      if (logged(store.root).at(-1)?.skip_reason !== 'timeout') break;
    }
    return out;
  };

  /** A store holding the gate documents and the project's CLAUDE.md. */
  const withDocs = <T>(run: (store: GateStore) => Promise<T>) =>
    withStore(async (store) => {
      await useMode('semantic');
      for (const d of DOCUMENTS) await ingestText(store, `${d.id}.md`, render(d));
      await ingestText(
        store,
        'CLAUDE.md',
        '# Rules\n\n## Branching\n\nNever squash the release branch; rebase it onto main nightly.\n',
      );
      // What happens to a hit that clears is the subject here, not the floor.
      conf(store.root, { relevanceFloor: 0.3 });
      return run(store);
    });

  it('injects an excerpt once per session, and logs its tokens', async () => {
    await withDocs((store) =>
      withHook(store, async (submit) => {
        const first = await ask(store, submit, ANSWERED.query, 'dedup');
        expect(injects(first)).toBe(true);
        expect(logged(store.root).at(-1)).toMatchObject({
          injected: true,
          arm: 'on',
          tokens: Math.ceil(first.length / 4),
        });
        expect(injects(await ask(store, submit, ANSWERED.query, 'dedup'))).toBe(false);
        expect(logged(store.root).at(-1)).toMatchObject({ injected: false, tokens: 0, deduped: 1 });
        expect(injects(await ask(store, submit, ANSWERED.query, 'another-session'))).toBe(true);
      }),
    );
  });

  it('injects nothing in a held-out session but logs what it would have', async () => {
    await withDocs(async (store) => {
      const saved = process.env.MONOMIND_SECOND_BRAIN;
      process.env.MONOMIND_SECOND_BRAIN = 'off';
      try {
        await withHook(store, async (submit) => {
          expect(await ask(store, submit, ANSWERED.query, 'held')).toBe('');
        });
      } finally {
        if (saved === undefined) delete process.env.MONOMIND_SECOND_BRAIN;
        else process.env.MONOMIND_SECOND_BRAIN = saved;
      }
      const line = logged(store.root).at(-1);
      expect(line).toMatchObject({ arm: 'off', injected: false, tokens: 0 });
      expect(line?.heldTokens).toBeGreaterThan(0);
      // A holdout share of 1 holds every session out.
      conf(store.root, { holdout: 1, relevanceFloor: 0.3 });
      await withHook(store, async (submit) => {
        expect(await ask(store, submit, ANSWERED.query, 'share')).toBe('');
      });
      expect(logged(store.root).at(-1)).toMatchObject({ arm: 'off' });
    });
  });

  it('leaves out text from the instruction files the session already holds', async () => {
    await withDocs((store) => {
      conf(store.root, { relevanceFloor: 0 });
      return withHook(store, async (submit) => {
        const out = await ask(
          store,
          submit,
          'should the release branch be squashed or rebased nightly',
          'rules',
        );
        expect(logged(store.root).at(-1)).toMatchObject({ corpus: 'second-brain' });
        expect(out).not.toContain('CLAUDE.md');
      });
    });
  });

  it("passes the project's floor to the server", async () => {
    await withDocs(async (store) => {
      conf(store.root, { relevanceFloor: 1.01 });
      await withHook(store, async (submit) => {
        expect(injects(await ask(store, submit, ANSWERED.query, 'high'))).toBe(false);
      });
      conf(store.root, { relevanceFloor: 0 });
      await withHook(store, async (submit) => {
        expect(
          injects(await ask(store, submit, 'how do I run the root tests in watch mode', 'low')),
        ).toBe(true);
      });
    });
  });
});
