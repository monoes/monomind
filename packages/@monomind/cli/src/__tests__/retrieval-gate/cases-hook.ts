/**
 * #899: prompts reach the document store, and the endpoint answers inside the
 * hook's deadline.
 *
 * `MONOMIND_RETRIEVAL_GATE_ROWS=50000` runs the latency case at the size of the
 * issue's acceptance criterion (minutes of seeding); the default is small
 * enough for every pull request.
 *
 * Two numbers are always reported but judged only when
 * `MONOMIND_RETRIEVAL_GATE_SCHEDULED=1` (the nightly run, which has the
 * machine to itself): the share of prompts answered on the FIRST attempt, and
 * the p95 of the requests a freshly started server answers while it reads the
 * stored vectors. A shared pull-request runner can starve a test worker, which
 * would make both flaky.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect } from 'vitest';
import { getBackend } from '../../memory/memory-bridge-backend.js';
import type { GateCase } from './gate.js';
import { hookModule, startEndpoint, withHook } from './hook-driver.js';
import { DOCUMENTS, QUESTIONS, render, UNANSWERABLE } from './retrievers.js';
import { seededRandom } from './stats.js';
import { type GateStore, ingestText, useMode } from './store.js';

const ROWS = Number(process.env.MONOMIND_RETRIEVAL_GATE_ROWS) || 5000;
const SHARE = 0.95;
const SCHEDULED = process.env.MONOMIND_RETRIEVAL_GATE_SCHEDULED === '1';

const PROMPTS = [...QUESTIONS.map((q) => q.query), ...UNANSWERABLE];

const reach: GateCase = {
  id: 'hook/reach',
  wants: 'at least 95% of eligible prompts are answered from the document store',
  async run(store) {
    await useMode('semantic');
    for (const d of DOCUMENTS) await ingestText(store, `${d.id}.md`, render(d));
    const log = path.join(store.root, '.monomind', 'metrics', 'second-brain.jsonl');
    const logged = () =>
      (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []).map(
        (line) => JSON.parse(line) as { corpus: string; skip_reason?: string },
      );
    // Speed is the latency case's subject, and a test worker can be starved of
    // CPU: a prompt that timed out is submitted again. No other miss is.
    const lines: ReturnType<typeof logged> = [];
    // The same prompts on their first attempt: what a user's single submit sees.
    let firstTried = 0;
    let firstReached = 0;
    await withHook(store, async (submit) => {
      for (const [i, prompt] of PROMPTS.entries()) {
        const before = logged().length;
        for (let attempt = 0; attempt < 3; attempt++) {
          await submit(prompt, `reach-${i}-${attempt}`);
          if (attempt === 0 && logged().length > before) {
            firstTried++;
            if (logged().at(-1)?.corpus === 'second-brain') firstReached++;
          }
          if (logged().at(-1)?.skip_reason !== 'timeout') break;
        }
        if (logged().length > before) lines.push(logged()[logged().length - 1]);
      }
    });
    expect(lines.length, 'eligible prompts').toBeGreaterThan(PROMPTS.length * 0.8);
    const reached = lines.filter((l) => l.corpus === 'second-brain').length;
    const missed = lines.filter((l) => l.corpus !== 'second-brain').map((l) => l.skip_reason);
    return {
      holds: reached >= lines.length * SHARE && (!SCHEDULED || firstReached >= firstTried * SHARE),
      observed:
        `${reached}/${lines.length} from the document store; missed: ${missed.join(', ') || 'none'}; ` +
        `first attempt ${firstReached}/${firstTried}${SCHEDULED ? '' : ' (not judged)'}`,
    };
  },
};

const WORDS = (
  'backup bucket nightly operator review deploy release policy retention audit token session ' +
  'cache index search graph vector memory agent hook prompt server dashboard latency budget ' +
  'config store document chunk summary install upgrade rollback schema migration query rank'
).split(' ');

/** `ROWS` embedded document chunks, written straight to the store. */
async function seed(store: GateStore): Promise<void> {
  // One ingest creates the store and its metadata log.
  await ingestText(store, 'seed.md', '# Seed\n\nThe seeded corpus starts here.\n');
  const backend = await getBackend();
  const random = seededRandom(899);
  const log = path.join(store.root, '.monomind', 'knowledge', 'doc-metadata.jsonl');
  const dimensions = (await backend.getByKey('knowledge:shared', firstKey(log))).embedding.length;
  const vector = () => {
    const v = Float32Array.from({ length: dimensions }, () => random() - 0.5);
    const norm = Math.hypot(...v);
    return v.map((x) => x / norm);
  };
  const text = () =>
    Array.from(
      { length: 320 },
      () => `${WORDS[Math.floor(random() * WORDS.length)]}${Math.floor(random() * 40)}`,
    ).join(' ');
  // The per-row full-text trigger scans that table: load first, index once.
  backend.driver.exec('DROP TRIGGER IF EXISTS memory_entries_fts_ai');
  const metadata: string[] = [];
  const now = Date.now();
  for (let start = 0; start < ROWS; start += 1000) {
    const batch = [];
    for (let i = start; i < Math.min(start + 1000, ROWS); i++) {
      const hash = `seed${Math.floor(i / 25)}`;
      const filePath = path.join(store.root, `${hash}.md`);
      if (i % 25 === 0)
        metadata.push(
          JSON.stringify({ filePath, contentHash: hash, chunkCount: 25, scope: 'shared' }),
        );
      batch.push({
        id: `seed-${i}`,
        key: `doc:${hash}:${i % 25}`,
        content: `§ Seed ${i}\n${text()}`,
        type: 'semantic',
        namespace: 'knowledge:shared',
        tags: ['document', `src:${filePath}`],
        metadata: {},
        accessLevel: 'private',
        createdAt: now,
        updatedAt: now,
        version: 1,
        references: [],
        accessCount: 0,
        lastAccessedAt: now,
        embedding: vector(),
      });
    }
    await backend.bulkInsert(batch);
  }
  backend.driver.exec(
    "INSERT INTO memory_entries_fts(entry_id, key, content) SELECT id, key, content FROM memory_entries WHERE id LIKE 'seed-%'",
  );
  fs.appendFileSync(log, `${metadata.join('\n')}\n`);
}

function firstKey(log: string): string {
  const { contentHash } = JSON.parse(fs.readFileSync(log, 'utf8').split('\n')[0]);
  return `doc:${contentHash}:0`;
}

/** How long the warm-up may take to read a seeded store into the server. */
const WARM_UP_MS = 30_000;

const latency: GateCase = {
  id: 'hook/endpoint-p95',
  wants: `on ${ROWS} stored chunks the endpoint answers the hook inside its deadline (p95)`,
  timeoutMs: 900_000,
  async run(store) {
    await useMode('semantic');
    await seed(store);
    const { timeoutMs, deadlineMs, excerptChars } = hookModule().secondBrain;
    const endpoint = await startEndpoint();
    const ask = async (query: string) => {
      const started = performance.now();
      const res = await fetch(`${endpoint.url}/api/knowledge/search`, {
        method: 'POST',
        body: JSON.stringify({ query, limit: 3, deadlineMs, excerptChars }),
      });
      const data = (await res.json()) as { results: unknown[]; partial?: string[] };
      return { ms: performance.now() - started, searched: !data.partial?.includes('documents') };
    };
    const times: number[] = [];
    let searched = 0;
    // A warmed server has its modules loaded, which the first request pays
    // for, and holds the stored vectors in memory (#899). Reading them after a
    // change takes several requests at this size when the pages are not in
    // memory: each request reads until its deadline and the rest is read
    // between requests. The warm-up repeats until the documents are searched
    // in full, and every request after the first must answer in time as well.
    const warm = { requests: 0, slowest: 0, done: false, ms: 0 };
    // Every request of the warm-up, the first included: the hook is one-shot,
    // so these are the waits of the first prompts after a server start (no retries).
    const cold: number[] = [];
    const warmingSince = performance.now();
    try {
      while (!warm.done && performance.now() - warmingSince < WARM_UP_MS) {
        const { ms, searched: full } = await ask('warm up the search');
        cold.push(ms);
        if (warm.requests++ > 0) warm.slowest = Math.max(warm.slowest, ms);
        warm.done = full;
      }
      warm.ms = performance.now() - warmingSince;
      for (const query of PROMPTS) {
        const { ms, searched: full } = await ask(query);
        times.push(ms);
        if (full) searched++;
      }
    } finally {
      endpoint.close();
    }
    times.sort((a, b) => a - b);
    cold.sort((a, b) => a - b);
    const at = (q: number) => Math.round(times[Math.floor(q * (times.length - 1))]);
    // Nearest rank (rounded up): with a few requests this is the slowest, i.e. the first one.
    const coldP95 = Math.round(cold[Math.max(0, Math.ceil(0.95 * cold.length) - 1)] ?? 0);
    const warmUp =
      `warm-up ${warm.requests} req in ${Math.round(warm.ms)} ms` +
      `${warm.done ? '' : ' (not finished)'}, slowest after the first ${Math.round(warm.slowest)} ms`;
    return {
      holds:
        warm.done &&
        warm.slowest < timeoutMs &&
        at(0.95) < timeoutMs &&
        searched >= times.length * SHARE &&
        (!SCHEDULED || coldP95 < timeoutMs),
      observed:
        `p50 ${at(0.5)} ms, p95 ${at(0.95)} ms (hook waits ${timeoutMs}), searched ${searched}/${times.length}; ` +
        `cold-start p95 ${coldP95} ms/${cold.length} req${SCHEDULED ? '' : ' (not judged)'}; ${warmUp}`,
    };
  },
};

export const HOOK_CASES: GateCase[] = [reach, latency];
