/** #899: the excerpt that is returned or injected must show the matched passage. */

import { expect } from 'vitest';
import { searchKnowledge } from '../../knowledge/document-pipeline.js';
import type { KnowledgeExcerpt } from '../../knowledge/document-types.js';
import type { GateCase } from './gate.js';
import { injectedExcerpts } from './hook-driver.js';
import { type GateStore, ingestText, useMode } from './store.js';

const ANSWER = 'qx-archive-7731';
const QUESTION = 'what is the name of the nightly backup bucket';

function sentences(topic: string, count: number): string {
  return Array.from(
    { length: count },
    (_, i) => `Step ${i + 1} of the ${topic} is reviewed by the operator on duty.`,
  ).join(' ');
}

/** One chunk whose answer sits well past the head. */
const BACKUPS =
  `# Backup operations\n\n${sentences('nightly backup job', 30)} ` +
  `The nightly backup bucket is named ${ANSWER}. ${sentences('nightly backup job', 6)}\n`;

async function backupHit(store: GateStore): Promise<KnowledgeExcerpt> {
  await useMode('semantic');
  await ingestText(store, 'backups.md', BACKUPS);
  const [hit] = await searchKnowledge(QUESTION, { rootDir: store.root });
  const offset = BACKUPS.indexOf(ANSWER);
  // The right chunk was retrieved; only its excerpt is under test.
  expect(offset).toBeGreaterThan(2000);
  expect(hit?.startChar).toBeLessThanOrEqual(offset);
  expect(hit?.endChar).toBeGreaterThan(offset);
  return hit;
}

const returnedAnswer: GateCase = {
  id: 'excerpt/returned-contains-answer',
  wants: 'the excerpt knowledge search returns contains the answer of its chunk',
  knownFailure: 899,
  async run(store) {
    const hit = await backupHit(store);
    return {
      holds: hit.text.includes(ANSWER),
      observed: `${hit.text.length} chars, answer at ${BACKUPS.indexOf(ANSWER)}: "${hit.text.slice(0, 60)}..."`,
    };
  },
};

const injectedAnswer: GateCase = {
  id: 'excerpt/injected-contains-answer',
  wants: 'the excerpt the prompt hook injects contains the answer',
  knownFailure: 899,
  async run(store) {
    await backupHit(store);
    const injected = await injectedExcerpts(store, QUESTION);
    expect(injected.length).toBeGreaterThan(0);
    return {
      holds: injected.some((text) => text.includes(ANSWER)),
      observed: injected.join(' / '),
    };
  },
};

/** Long enough that the second section lands in a later chunk. */
function twoSections(head: string, title: string): string {
  return (
    `${head}\n# ${title}\n\n## Install\n\n${sentences('installation', 55)}\n\n` +
    `## Retention\n\nOrbit keeps audit logs for 400 days.\n\n${sentences('retention review', 10)}\n`
  );
}

const HEADS = {
  'html-banner':
    '<p align="center"><img src="https://example.invalid/orbit-banner.svg" alt="Orbit"></p>\n' +
    '<p align="center"><a href="https://example.invalid/ci">build status</a></p>\n',
  frontmatter: '---\ntitle: Orbit operations\nowner: finance-team\ntags: [ops]\n---\n',
};

/** Raw markup or metadata at the head of an excerpt, after its section line. */
function startsWithNoise(text: string): boolean {
  const body = text.replace(/^\s*§[^\n]*\n/, '').trimStart();
  return /^(<[a-z!/]|---|title:|owner:|tags:)/i.test(body);
}

function cleanHead(kind: keyof typeof HEADS, surface: 'returned' | 'injected'): GateCase {
  return {
    id: `excerpt/${surface}-skips-${kind}`,
    wants: `no ${surface} excerpt begins with ${kind === 'frontmatter' ? 'frontmatter' : 'raw HTML'}`,
    knownFailure: 899,
    async run(store) {
      await useMode('semantic');
      await ingestText(store, 'orbit.md', twoSections(HEADS[kind], 'Orbit'));
      const query = 'how long does Orbit keep audit logs for retention';
      const hits = await searchKnowledge(query, { rootDir: store.root });
      expect(hits[0]?.chunkIndex, 'the answer is in a later chunk').toBeGreaterThan(0);
      const texts =
        surface === 'returned' ? hits.map((h) => h.text) : await injectedExcerpts(store, query);
      expect(texts.length).toBeGreaterThan(0);
      const noisy = texts.filter(startsWithNoise);
      return {
        holds: noisy.length === 0,
        observed: `${noisy.length}/${texts.length} noisy; first: "${(noisy[0] ?? texts[0]).slice(0, 80)}"`,
      };
    },
  };
}

const shortChunk: GateCase = {
  id: 'excerpt/short-document',
  wants: 'a short document is returned and injected with its answer',
  async run(store) {
    await useMode('semantic');
    await ingestText(
      store,
      'short.md',
      `# Backups\n\nThe nightly backup bucket is named ${ANSWER}.\n`,
    );
    const [hit] = await searchKnowledge(QUESTION, { rootDir: store.root });
    const injected = await injectedExcerpts(store, QUESTION);
    return {
      holds: hit?.text.includes(ANSWER) === true && injected.some((t) => t.includes(ANSWER)),
      observed: injected.join(' / '),
    };
  },
};

export const EXCERPT_CASES: GateCase[] = [
  returnedAnswer,
  injectedAnswer,
  cleanHead('html-banner', 'returned'),
  cleanHead('html-banner', 'injected'),
  cleanHead('frontmatter', 'returned'),
  cleanHead('frontmatter', 'injected'),
  shortChunk,
];
