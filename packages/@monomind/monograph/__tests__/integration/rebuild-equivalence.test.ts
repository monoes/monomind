/**
 * #871: property test. Whatever sequence of edits and builds an index has been
 * through, a normal build must equal `--force` into an empty database: the same
 * nodes (community_id and properties included) and the same edges.
 */
import { renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type BuildOptions,
  buildAsync,
  buildIncrementalAsync,
  runGlobalPhasesAsync,
} from '../../src/pipeline/orchestrator.js';
import { watchAsync } from '../../src/watch/watcher.js';
import { fileEventsArrive } from '../watch/fs-watch-probe.js';
import {
  cleanSnapshot,
  FIXTURE,
  makeRepo,
  removeRepo,
  snapshot,
  writeFiles,
} from './rebuild-fixture.js';

/** Small seeded generator (mulberry32), so a failing sequence can be replayed. */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Mutation = (repo: string, files: Map<string, string>, step: number) => void;

function put(repo: string, files: Map<string, string>, rel: string, content: string): void {
  files.set(rel, content);
  writeFiles(repo, { [rel]: content });
}

function drop(repo: string, files: Map<string, string>, rel: string): void {
  files.delete(rel);
  rmSync(join(repo, rel), { force: true });
}

const pick = <T>(random: () => number, items: T[]): T => items[Math.floor(random() * items.length)];

function mutations(random: () => number): Mutation[] {
  const existing = (files: Map<string, string>, ext: RegExp) =>
    [...files.keys()].filter((f) => ext.test(f)).sort();
  const edit =
    (ext: RegExp, change: (content: string, step: number) => string): Mutation =>
    (repo, files, step) => {
      const candidates = existing(files, ext);
      if (candidates.length === 0) return;
      const rel = pick(random, candidates);
      put(repo, files, rel, change(files.get(rel) as string, step));
    };
  return [
    edit(/\.(ts|mjs)$/, (c, s) => `${c}export function added${s}() { return sum([${s}]); }\n`),
    edit(/\.ts$/, (c, s) => `${c}export const arrow${s} = (n: number) => main() + n;\n`),
    // Removes a line, so symbols move and disappear.
    edit(/\.(ts|py|mjs)$/, (c) => {
      const lines = c.split('\n');
      lines.splice(Math.floor(random() * lines.length), 1);
      return lines.join('\n');
    }),
    edit(/\.(md|txt)$/, (c, s) => `${c}\n## Part ${s}\n\nUses \`added${s}\` and \`sum\`. #part\n`),
    // Moves every heading of a document down.
    edit(/\.md$/, (c) => c.replace(/^# /m, 'intro\n\n# ')),
    (repo, files, s) =>
      put(
        repo,
        files,
        `src/extra${s}.ts`,
        `import * as math from './math.js';\nexport function extra${s}() { return math.sum([]); }\n`,
      ),
    (repo, files, s) =>
      put(repo, files, `docs/extra${s}.md`, `# Extra ${s}\n\nSee \`extra${s}\`. #math #extra\n`),
    (repo, files) => {
      const candidates = existing(files, /\.(ts|md|txt|py|mjs)$/);
      if (candidates.length > 0) drop(repo, files, pick(random, candidates));
    },
    (repo, files, s) => {
      const candidates = existing(files, /\.(ts|md)$/);
      if (candidates.length === 0) return;
      const from = pick(random, candidates);
      const to = from.replace(/(\.\w+)$/, `_${s}$1`);
      renameSync(join(repo, from), join(repo, to));
      files.set(to, files.get(from) as string);
      files.delete(from);
    },
    // Brings a deleted fixture file back.
    (repo, files) => {
      const gone = Object.keys(FIXTURE).filter((f) => !files.has(f));
      if (gone.length === 0) return;
      const rel = pick(random, gone);
      put(repo, files, rel, FIXTURE[rel]);
    },
  ];
}

/** How the index is brought up to date; each seed walks the list from its own offset. */
const BUILDS = ['plain', 'watch', 'interrupted', 'scope', 'scope', 'force'] as const;

const repos: string[] = [];
const newRepo = (files?: Record<string, string>): string => {
  const repo = makeRepo(files);
  repos.push(repo);
  return repo;
};

afterEach(() => {
  while (repos.length > 0) removeRepo(repos.pop() as string);
});

describe('an incremental rebuild equals a clean build (#871)', () => {
  it.each([1, 2, 3])('after a random sequence of edits and builds (seed %i)', async (seed) => {
    const random = seeded(seed);
    const repo = newRepo();
    const files = new Map(Object.entries(FIXTURE));
    const options: BuildOptions = { includeToolAssets: true };
    const change = mutations(random);
    let codeOnly = false;
    await buildAsync(repo, options);

    for (let step = 1; step <= BUILDS.length; step++) {
      for (let n = Math.floor(random() * 3); n >= 0; n--) pick(random, change)(repo, files, step);
      const kind = BUILDS[(step + seed * 2) % BUILDS.length];
      if (kind === 'watch') {
        await buildIncrementalAsync(repo, [join(repo, 'src/math.ts')], options);
        await runGlobalPhasesAsync(repo, options);
      } else if (kind === 'interrupted') {
        const interrupt = buildAsync(repo, {
          ...options,
          onProgress: (p) => {
            if (p.phase === 'summaries') throw new Error('interrupted');
          },
        });
        await expect(interrupt).rejects.toThrow('interrupted');
        await buildAsync(repo, options);
      } else if (kind === 'scope') {
        codeOnly = !codeOnly;
        await buildAsync(repo, { ...options, codeOnly });
      } else {
        await buildAsync(repo, { ...options, force: kind === 'force' });
      }

      expect(snapshot(repo), `seed ${seed}, step ${step} (${kind})`).toEqual(
        await cleanSnapshot(repo, { ...options, codeOnly }),
      );
    }
  }, 300000);

  it.each([false, true])(
    'stays identical over repeated builds of an unchanged tree (tool assets: %s)',
    async (includeToolAssets) => {
      const repo = newRepo();
      await buildAsync(repo, { includeToolAssets });
      const first = snapshot(repo);
      expect(first.nodes.length).toBeGreaterThan(0);
      for (let i = 0; i < 3; i++) {
        await buildAsync(repo, { includeToolAssets });
        expect(snapshot(repo), `rebuild ${i + 1}`).toEqual(first);
      }
      expect(first).toEqual(await cleanSnapshot(repo, { includeToolAssets }));
    },
    120000,
  );

  // reason: needs fs.watch events, which a macOS Seatbelt sandbox does not deliver (#798)
  it.skipIf(!fileEventsArrive('rebuild-equivalence'))(
    'after a rebuild the watcher triggered',
    async () => {
      const repo = newRepo();
      await buildAsync(repo);
      let updates = 0;
      const watcher = await watchAsync(repo, {
        debounceMs: 200,
        idleTimeoutMs: 0,
        onProgress: (p) => {
          if (p.message?.startsWith('Graph updated')) updates++;
        },
      });
      try {
        writeFiles(repo, { 'docs/guide.md': '# Rewritten\n\n`sum` only. #math\n' });
        rmSync(join(repo, 'src/shape.ts'));
        writeFiles(repo, { 'src/math.ts': 'export function sum(): number { return 0; }\n' });
        await expect.poll(() => updates, { timeout: 30000, interval: 50 }).toBeGreaterThan(0);
      } finally {
        await watcher.stop();
      }
      await runGlobalPhasesAsync(repo);
      expect(snapshot(repo)).toEqual(await cleanSnapshot(repo));
    },
    90000,
  );
});
