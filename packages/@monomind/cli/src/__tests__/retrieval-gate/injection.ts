/**
 * What the prompt hook puts in front of the model (#900): every gate question,
 * every unanswerable one and every near miss is submitted to the real hook, on
 * the warm endpoint (semantic and keyword-only) and on the keyword fallback the
 * hook uses when no dashboard answers. Also collects the evidence the endpoint
 * returns per hit, which is what the injection floors are calibrated on.
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assignSplits, type Split } from '../../knowledge/eval/golden-set.js';
import { hookModule, startEndpoint, withHook } from './hook-driver.js';
import { DOCUMENTS, NEAR_MISS, QUESTIONS, render, UNANSWERABLE } from './retrievers.js';
import type { GateStore } from './store.js';

export type Kind = 'answerable' | 'unanswerable' | 'near-miss';

export interface Prompt {
  id: string;
  query: string;
  kind: Kind;
  relevant: string[];
  answer?: string;
  split: Split;
}

const splitOf = (ids: string[]) => assignSplits(ids.map((id) => ({ id, query: id, relevant: [] })));
const answerableSplit = splitOf(QUESTIONS.map((q) => q.id));
const unanswerableSplit = splitOf(UNANSWERABLE);
const nearMissSplit = splitOf(NEAR_MISS.map((q) => q.id));

export const PROMPTS: Prompt[] = [
  ...QUESTIONS.map((q) => ({
    id: q.id,
    query: q.query,
    kind: 'answerable' as const,
    relevant: q.relevant,
    answer: q.answer,
    split: answerableSplit.get(q.id) as Split,
  })),
  ...UNANSWERABLE.map((query) => ({
    id: query,
    query,
    kind: 'unanswerable' as const,
    relevant: [],
    split: unanswerableSplit.get(query) as Split,
  })),
  ...NEAR_MISS.map((q) => ({
    id: q.id,
    query: q.query,
    kind: 'near-miss' as const,
    relevant: [],
    split: nearMissSplit.get(q.id) as Split,
  })),
];

/** What the hook printed for one prompt. */
export interface Delivery {
  id: string;
  /** Documents of the injected excerpts, in order. */
  injected: string[];
  /** The answer string is in the injected text. */
  answerShown: boolean;
  /** Printed block, in tokens (characters / 4). */
  tokens: number;
  ms: number;
  /** The logged score of the first hit, injected or not. */
  topScore: number | null;
}

/** The document id an excerpt line names, from its `[source · kind]` label. */
const docOf = (line: string): string | null => {
  const label = /^ {2}• \[([^\]]*)\]/.exec(line)?.[1];
  if (!label) return null;
  return (label.split(' · ')[0].split('/').pop() ?? '').replace(/\.md$/, '');
};

export function delivery(
  prompt: Prompt,
  output: string,
  ms: number,
  topScore: number | null = null,
): Delivery {
  const block = /\[SECOND BRAIN\] \d+ relevant excerpt/.test(output) ? output : '';
  const lines = block.split('\n');
  return {
    id: prompt.id,
    injected: lines.map(docOf).filter((d): d is string => d !== null),
    answerShown: !!prompt.answer && block.includes(prompt.answer),
    tokens: Math.ceil(block.length / 4),
    ms,
    topScore,
  };
}

const telemetryOf = (root: string) => path.join(root, '.monomind', 'metrics', 'second-brain.jsonl');
interface Logged {
  skip_reason?: string;
  topScore?: number | null;
}
const lastLogged = (root: string): Logged => {
  const file = telemetryOf(root);
  if (!fs.existsSync(file)) return {};
  const last = fs.readFileSync(file, 'utf8').trim().split('\n').at(-1);
  return last ? (JSON.parse(last) as Logged) : {};
};

/** Every prompt through the hook on the warm endpoint, one session each. */
export async function viaEndpoint(store: GateStore, tag: string): Promise<Delivery[]> {
  return withHook(store, async (submit) => {
    const out: Delivery[] = [];
    for (const p of PROMPTS) {
      let printed = '';
      let ms = 0;
      // A starved test worker can miss the hook's wait: only a timeout is retried.
      for (let attempt = 0; attempt < 3; attempt++) {
        const started = performance.now();
        printed = await submit(p.query, `inj-${tag}-${p.id}-${attempt}`.replace(/\W+/g, '-'));
        ms = performance.now() - started;
        if (lastLogged(store.root).skip_reason !== 'timeout') break;
      }
      out.push(delivery(p, printed, ms, lastLogged(store.root).topScore ?? null));
    }
    return out;
  });
}

const HELPERS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../../.claude/helpers',
);

interface FallbackSearch {
  (
    query: string,
    opts: Record<string, unknown>,
  ): Promise<Array<{ key: string; score: number; metadata?: { filePath?: string } }>>;
}

export const fallbackSearchFn = (dir: string): FallbackSearch =>
  (
    createRequire(import.meta.url)(path.join(HELPERS, 'utils', 'micro-agents.cjs')) as {
      _buildKnowledgeSearchFn(dir: string): FallbackSearch;
    }
  )._buildKnowledgeSearchFn(dir);

/** The gate documents as the keyword fallback's chunk file. */
export function writeChunks(root: string): string {
  const dir = path.join(root, '.monomind', 'knowledge');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'chunks.jsonl'),
    DOCUMENTS.map((d) =>
      JSON.stringify({
        chunkId: `${d.id}-0`,
        namespace: 'knowledge:shared',
        text: render(d),
        metadata: { filePath: path.join(root, `${d.id}.md`) },
      }),
    ).join('\n') + '\n',
  );
  return dir;
}

/** Every prompt through the hook with no dashboard: the keyword fallback.
 *  `floor` overrides the hook's floor (0 shows every prompt's best chunk). */
export async function viaFallback(
  store: GateStore,
  floor?: number,
  tag = 'fallback',
): Promise<Delivery[]> {
  const dir = writeChunks(store.root);
  const conf = path.join(store.root, '.monomind', 'second-brain.json');
  if (floor === undefined) fs.rmSync(conf, { force: true });
  else fs.writeFileSync(conf, JSON.stringify({ relevanceFloor: floor }));
  const hook = hookModule();
  const quiet = process.env.MONOMIND_HOOK_QUIET;
  const log = console.log;
  process.env.MONOMIND_HOOK_QUIET = '1';
  const out: Delivery[] = [];
  try {
    for (const p of PROMPTS) {
      const lines: string[] = [];
      console.log = (...args: unknown[]) => {
        lines.push(args.join(' '));
      };
      const started = performance.now();
      try {
        await hook.handle({
          prompt: p.query,
          hookInput: { session_id: `inj-${tag}-${p.id}`.replace(/\W+/g, '-') },
          CWD: store.root,
          isSimpleCommand: () => false,
          _buildKnowledgeSearchFn: () => fallbackSearchFn(dir),
          runWithTimeout: async (search: () => Promise<unknown>) => search(),
        });
      } finally {
        console.log = log;
      }
      out.push(
        delivery(
          p,
          lines.join('\n'),
          performance.now() - started,
          lastLogged(store.root).topScore ?? null,
        ),
      );
    }
  } finally {
    console.log = log;
    if (quiet === undefined) delete process.env.MONOMIND_HOOK_QUIET;
    else process.env.MONOMIND_HOOK_QUIET = quiet;
  }
  return out;
}

/** One hit as the endpoint serves it, reduced to its evidence. */
export interface Evidence {
  doc: string;
  surface: 'document' | 'rule' | 'kg' | 'memory';
  method?: string;
  cosine?: number;
  coverage?: number;
  relevance?: number;
  score: number;
}

/** The endpoint's hits for every prompt, as the hook asks for them. */
export async function endpointEvidence(): Promise<Map<string, Evidence[]>> {
  const { excerptChars } = hookModule().secondBrain;
  const endpoint = await startEndpoint();
  const out = new Map<string, Evidence[]>();
  try {
    for (const p of PROMPTS) {
      const res = await fetch(`${endpoint.url}/api/knowledge/search`, {
        method: 'POST',
        body: JSON.stringify({ query: p.query, limit: 3, excerptChars, excludeCaptures: true }),
      });
      const data = (await res.json()) as { results: Array<Record<string, unknown>> };
      out.set(
        p.id,
        data.results.map((r) => {
          const src = ((r.tags as string[]) ?? []).find((t) => t.startsWith('src:'));
          return {
            doc: (src?.slice(4).split('/').pop() ?? String(r.key)).replace(/\.md$/, ''),
            surface: r.rule ? 'rule' : r.triplet ? 'kg' : r.memory ? 'memory' : 'document',
            method: r.method as string | undefined,
            cosine: r.cosine as number | undefined,
            coverage: r.coverage as number | undefined,
            relevance: r.relevance as number | undefined,
            score: r.score as number,
          };
        }),
      );
    }
  } finally {
    endpoint.close();
  }
  return out;
}
