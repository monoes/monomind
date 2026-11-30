// What brief puts first: project documents over library skill documents and
// agent instruction files, and a function or class for the blast radius.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getMonographBrief } from '../../mcp-tools/brief.js';
import { rankDocuments } from '../../mcp-tools/doc-rank.js';
import { buildAsync } from '../../pipeline/orchestrator.js';

const FILES: Record<string, string> = {
  'src/retry.ts':
    'export const RETRY_DELAY_MS = 500;\n' +
    '/** Delay before the next retry. */\n' +
    'export function retryAfter(attempt: number) { return attempt * RETRY_DELAY_MS; }\n',
  // No call among the hits, so brief keeps the search order (#890).
  'src/worker.ts': 'export function work() { return 1; }\n',
  'org-skills/queueing/SKILL.md': '# Queueing\n\n## Retry delay\n\nRetry delay ms advice.\n',
  'org-skills/queueing/references/retry-delay.md':
    '# Retry delay ms\n\n## Retry delay ms playbook\n\nRetry delay ms.\n',
  'AGENTS.md': '# Retry delay ms\n\n## Retry delay ms rules\n\nRetry delay ms.\n',
  'docs/queue.md': '# Queue\n\n## Retry delay ms of the queue\n\nHow long the queue waits.\n',
};

describe('getMonographBrief noise', () => {
  let tmpDir: string;
  let db: Database.Database;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'brief-noise-'));
    for (const [path, content] of Object.entries(FILES)) {
      mkdirSync(dirname(join(tmpDir, path)), { recursive: true });
      writeFileSync(join(tmpDir, path), content);
    }
    await buildAsync(tmpDir);
    db = new Database(join(tmpDir, '.monomind', 'monograph.db'), { readonly: true });
  }, 60_000);

  afterAll(() => {
    db?.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('computes the blast radius of a function, not of the constant ranked above it', async () => {
    const brief = await getMonographBrief(db, 'retry delay ms');
    const labels = brief.entryPoints.map((e) => e.node.name);
    expect(labels.indexOf('RETRY_DELAY_MS')).toBeLessThan(labels.indexOf('retryAfter'));
    expect(brief.impact?.name).toBe('retryAfter');
  });

  it('keeps documents out of the code entry points', async () => {
    const brief = await getMonographBrief(db, 'retry delay ms');
    const documents = brief.entryPoints.filter((e) => e.node.filePath?.endsWith('.md'));
    expect(documents).toEqual([]);
  });

  it('lists the project document before skill documents and instruction files', async () => {
    const brief = await getMonographBrief(db, 'retry delay ms', { docs: 5 });
    expect(brief.docs[0]?.filePath).toBe('docs/queue.md');
    const paths = brief.docs.map((d) => d.filePath ?? '');
    const lastProject = paths.lastIndexOf('docs/queue.md');
    for (const path of paths.slice(0, lastProject)) expect(path).toBe('docs/queue.md');
  });

  it('down-weights documents of a skill library and puts instruction files last', () => {
    const hit = (filePath: string, relevance: number) => ({ filePath, relevance });
    const ranked = rankDocuments(db, [
      hit('AGENTS.md', 2),
      hit('org-skills/queueing/references/retry-delay.md', 1.5),
      hit('docs/queue.md', 1),
      hit('src/retry.ts', 0.9),
      hit('org-skills/queueing/SKILL.md', 0.2),
    ]);
    expect(ranked.map((r) => r.filePath)).toEqual([
      'docs/queue.md',
      'src/retry.ts',
      'org-skills/queueing/references/retry-delay.md',
      'org-skills/queueing/SKILL.md',
      'AGENTS.md',
    ]);
  });

  it('keeps a skill document that is much closer to the task than the rest', () => {
    const ranked = rankDocuments(db, [
      { filePath: 'docs/queue.md', relevance: 0.1 },
      { filePath: 'org-skills/queueing/SKILL.md', relevance: 1 },
    ]);
    expect(ranked[0]?.filePath).toBe('org-skills/queueing/SKILL.md');
  });
});
