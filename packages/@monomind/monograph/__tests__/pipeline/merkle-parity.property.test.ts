/**
 * Property test for Opportunity 6: replays multi-commit sequences incrementally
 * using Merkle dirty-file discovery and 1-hop scoped re-linking (with deferred
 * global phases), asserting exact node and edge parity against a clean full
 * build at every commit — plus full community/report parity after the idle step.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hasPendingGlobalPhases } from '../../src/pipeline/incremental-sync.js';
import { readMerkleRootHash } from '../../src/pipeline/merkle.js';
import {
  buildAsync,
  buildIncrementalAsync,
} from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';
import type { PipelineProgress } from '../../src/types.js';

function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(rng: () => number, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)];

const INITIAL_REPO: Record<string, string> = {
  '.gitignore': '.monomind/\n',
  'src/math.ts': [
    '/** Core arithmetic helpers. */',
    'export function add(a: number, b: number): number { return a + b; }',
    'export function mul(a: number, b: number): number { return a * b; }',
    'export const SCALE = 2;',
    '',
  ].join('\n'),
  'src/barrel.ts': [
    "export { add, SCALE } from './math.js';",
    "export * from './shapes.js';",
    '',
  ].join('\n'),
  'src/shapes.ts': [
    'export interface Measurable { measure(): number; }',
    'export class BaseShape { tag(): string { return "base"; } }',
    'export class Box extends BaseShape implements Measurable {',
    '  measure(): number { return 10; }',
    '  tag(): string { return "box:" + this.measure(); }',
    '}',
    '',
  ].join('\n'),
  'src/app.ts': [
    "import { add, Box } from './barrel.js';",
    "import * as math from './math.js';",
    'export function compute(): number {',
    '  const b = new Box();',
    '  return add(b.measure(), math.mul(2, math.SCALE));',
    '}',
    '',
  ].join('\n'),
  'src/server.ts': [
    "import { compute } from './app.js';",
    'export function handleCompute(): number { return compute(); }',
    "app.get('/compute', handleCompute);",
    "server.tool('run_compute', handleCompute);",
    '',
  ].join('\n'),
  'src/__tests__/math.test.ts': [
    "import { add } from '../math.js';",
    'export function testAdd(): number { return add(3, 4); }',
    '',
  ].join('\n'),
  'docs/overview.md': [
    '# Overview',
    '',
    'Uses `add`, `compute`, and `Box`. #core #math',
    '',
  ].join('\n'),
};

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeFiles(repo: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repo, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=test@test.dev', '-c', 'user.name=Test', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => [k, canonicalJson(v)]),
  );
}

interface ParitySnapshot {
  nodes: string[];
  edges: string[];
  communities?: string[];
}

/**
 * Snapshot nodes and edges from `repo`. When `includeGlobal` is false, ignores
 * deferred global columns (`community_id` and `churnScore`), checking strict
 * parity of every node identity/span/export/property and every edge.
 */
function readParitySnapshot(repo: string, includeGlobal: boolean): ParitySnapshot {
  const db = openDb(join(repo, '.monomind', 'monograph.db'));
  try {
    const rawNodes = db.prepare('SELECT * FROM nodes').all() as Array<Record<string, unknown>>;
    const nodes = rawNodes
      .map((r) => {
        const copy: Record<string, unknown> = { ...r };
        if (typeof copy.properties === 'string') {
          const parsed = JSON.parse(copy.properties) as Record<string, unknown>;
          if (!includeGlobal) delete parsed.churnScore;
          copy.properties = Object.keys(parsed).length > 0 ? canonicalJson(parsed) : null;
        }
        if (!includeGlobal) delete copy.community_id;
        return JSON.stringify(copy);
      })
      .sort();

    const edges = (db.prepare('SELECT * FROM edges').all() as Array<Record<string, unknown>>)
      .map((e) => JSON.stringify(e))
      .sort();

    if (!includeGlobal) return { nodes, edges };
    const communities = (
      db.prepare('SELECT * FROM communities').all() as Array<Record<string, unknown>>
    )
      .map((c) => JSON.stringify(c))
      .sort();
    return { nodes, edges, communities };
  } finally {
    closeDb(db);
  }
}

async function cleanBuildSnapshot(repo: string, includeGlobal: boolean): Promise<ParitySnapshot> {
  const copy = makeTempDir('mg-merkle-clean-');
  cpSync(repo, copy, {
    recursive: true,
    filter: (src) => !['.monomind', '.git'].includes(relative(repo, src).split(sep)[0]),
  });
  git(copy, 'init', '-q');
  git(copy, 'add', '-A');
  git(copy, 'commit', '-qm', 'clean');
  await buildAsync(copy, { force: true, onProgress: () => {} });
  return readParitySnapshot(copy, includeGlobal);
}

type RepoMutation = (repo: string, files: Map<string, string>, commitIdx: number) => void;

function createMutations(rng: () => number): RepoMutation[] {
  const put = (repo: string, files: Map<string, string>, rel: string, content: string) => {
    files.set(rel, content);
    writeFiles(repo, { [rel]: content });
  };
  const drop = (repo: string, files: Map<string, string>, rel: string) => {
    files.delete(rel);
    rmSync(join(repo, rel), { force: true });
  };

  return [
    // 1. Modify leaf math.ts body & add an export
    (repo, files, c) => {
      const prev = files.get('src/math.ts') ?? INITIAL_REPO['src/math.ts'];
      put(
        repo,
        files,
        'src/math.ts',
        `${prev}export function step${c}(n: number): number { return add(n, ${c}); }\n`,
      );
    },
    // 2. Modify barrel re-exports
    (repo, files, c) => {
      const useStar = c % 2 === 0;
      const body = useStar
        ? "export * from './math.js';\nexport * from './shapes.js';\n"
        : "export { add, mul, SCALE } from './math.js';\nexport { Box } from './shapes.js';\n";
      put(repo, files, 'src/barrel.ts', body);
    },
    // 3. Modify shapes heritage / methods
    (repo, files, c) => {
      put(
        repo,
        files,
        'src/shapes.ts',
        [
          'export interface Measurable { measure(): number; }',
          `export class BaseShape { tag(): string { return "base-${c}"; } }`,
          'export class Box extends BaseShape implements Measurable {',
          `  measure(): number { return ${10 + c}; }`,
          '  tag(): string { return "box:" + this.measure(); }',
          '}',
          `export class Extra${c} extends BaseShape { extra(): number { return ${c}; } }`,
          '',
        ].join('\n'),
      );
    },
    // 4. Add a new helper module and import it from app.ts
    (repo, files, c) => {
      put(
        repo,
        files,
        `src/helper${c}.ts`,
        `import { add } from './math.js';\nexport function help${c}(x: number): number { return add(x, ${c}); }\n`,
      );
      const app = files.get('src/app.ts') ?? INITIAL_REPO['src/app.ts'];
      put(
        repo,
        files,
        'src/app.ts',
        `import { help${c} } from './helper${c}.js';\n${app}export function callHelp${c}(): number { return help${c}(1); }\n`,
      );
    },
    // 5. Update markdown doc referencing symbols
    (repo, files, c) => {
      const doc = files.get('docs/overview.md') ?? INITIAL_REPO['docs/overview.md'];
      put(
        repo,
        files,
        'docs/overview.md',
        `${doc}\n## Commit ${c}\n\nMentions \`add\`, \`step${c}\`, and \`handleCompute\`. #commit${c}\n`,
      );
    },
    // 6. Delete a generated helper if one exists, else edit server.ts
    (repo, files, c) => {
      const helpers = [...files.keys()].filter((f) => /^src\/helper\d+\.ts$/.test(f)).sort();
      if (helpers.length > 0) {
        drop(repo, files, pick(rng, helpers));
      } else {
        put(
          repo,
          files,
          'src/server.ts',
          [
            "import { compute } from './app.js';",
            `export function handleCompute(): number { return compute() + ${c}; }`,
            "app.get('/compute', handleCompute);",
            `app.post('/ping-${c}', handleCompute);`,
            "server.tool('run_compute', handleCompute);",
            '',
          ].join('\n'),
        );
      }
    },
    // 7. Rename a helper or add a fresh test file
    (repo, files, c) => {
      const helpers = [...files.keys()].filter((f) => /^src\/helper\d+\.ts$/.test(f)).sort();
      if (helpers.length > 0) {
        const from = pick(rng, helpers);
        const to = `src/renamed_${c}.ts`;
        renameSync(join(repo, from), join(repo, to));
        files.set(to, files.get(from)!);
        files.delete(from);
      } else {
        put(
          repo,
          files,
          `src/__tests__/extra_${c}.test.ts`,
          `import { compute } from '../app.js';\nexport function testExtra${c}() { return compute(); }\n`,
        );
      }
    },
  ];
}

afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe('Merkle incremental multi-commit parity property tests', () => {
  it.each([101, 202, 303, 404, 505])(
    'maintains exact node and edge parity across 6 incremental commits (seed %i)',
    async (seed) => {
      const rng = seeded(seed);
      const repo = makeTempDir(`mg-merkle-prop-${seed}-`);
      const files = new Map(Object.entries(INITIAL_REPO));
      git(repo, 'init', '-q');
      writeFiles(repo, INITIAL_REPO);
      git(repo, 'add', '-A');
      git(repo, 'commit', '-qm', 'initial');

      // Initial clean build persists the Merkle hash tree.
      const initRes = await buildAsync(repo, { onProgress: () => {} });
      expect(initRes.status).toBe('built');

      const muts = createMutations(rng);
      for (let commitIdx = 1; commitIdx <= 6; commitIdx++) {
        // Apply 1–2 mutations and create a real git commit.
        const count = 1 + Math.floor(rng() * 2);
        for (let k = 0; k < count; k++) pick(rng, muts)(repo, files, commitIdx);
        git(repo, 'add', '-A');
        const status = git(repo, 'status', '--porcelain');
        if (!status) continue;
        git(repo, 'commit', '-qm', `commit-${commitIdx}`);

        // Incremental sync using pure Merkle discovery (no changedAbsPaths argument!).
        const events: PipelineProgress[] = [];
        const incRes = await buildIncrementalAsync(repo, undefined, {
          onProgress: (p) => events.push(p),
        });
        expect(incRes?.status).toBe('built');
        expect(
          events.some((e) => e.phase === 'incremental' && e.message?.includes('Incremental sync:')),
          `seed ${seed}, commit ${commitIdx}: expected scoped incremental sync`,
        ).toBe(true);
        expect(events.some((e) => e.phase === 'communities')).toBe(false);

        const db = openDb(join(repo, '.monomind', 'monograph.db'));
        const pending = hasPendingGlobalPhases(db);
        closeDb(db);
        expect(pending).toBe(true);

        // Node and edge parity against a clean full build of the same commit.
        const incSnap = readParitySnapshot(repo, false);
        const cleanSnap = await cleanBuildSnapshot(repo, false);
        expect(incSnap, `seed ${seed}, commit ${commitIdx}`).toEqual(cleanSnap);
      }

      // Idle step via buildAsync runs ONLY deferred global phases (no full re-parse).
      const idleEvents: PipelineProgress[] = [];
      const idleRes = await buildAsync(repo, { onProgress: (p) => idleEvents.push(p) });
      expect(idleRes.status).toBe('built');
      expect(idleEvents.some((e) => e.phase === 'communities')).toBe(true);
      expect(idleEvents.some((e) => e.phase === 'parse')).toBe(false);

      // Full parity including communities & community_id after idle global step.
      const finalSnap = readParitySnapshot(repo, true);
      const finalClean = await cleanBuildSnapshot(repo, true);
      // Note: cleanBuildSnapshot has 1 commit while repo has 7 commits, so churnScore differs;
      // verify communities & community_id parity explicitly while ignoring churnScore.
      const stripChurn = (snap: ParitySnapshot): ParitySnapshot => ({
        ...snap,
        nodes: snap.nodes.map((line) => {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (obj.properties && typeof obj.properties === 'object') {
            const p = { ...(obj.properties as Record<string, unknown>) };
            delete p.churnScore;
            obj.properties = Object.keys(p).length > 0 ? p : null;
          }
          return JSON.stringify(obj);
        }),
      });
      expect(stripChurn(finalSnap)).toEqual(stripChurn(finalClean));
    },
    180_000,
  );

  it('replays a real multi-commit git checkout history incrementally with exact parity', async () => {
    const repo = makeTempDir('mg-merkle-checkout-');
    git(repo, 'init', '-q');
    writeFiles(repo, INITIAL_REPO);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'c0');
    const commits: string[] = [git(repo, 'rev-parse', 'HEAD')];

    // Commit 1: edit leaf + add function
    writeFiles(repo, {
      'src/math.ts': `${INITIAL_REPO['src/math.ts']}export function sub(a: number, b: number) { return a - b; }\n`,
    });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'c1');
    commits.push(git(repo, 'rev-parse', 'HEAD'));

    // Commit 2: barrel switches to export * and app uses sub
    writeFiles(repo, {
      'src/barrel.ts': "export * from './math.js';\nexport * from './shapes.js';\n",
      'src/app.ts':
        "import { add, sub, Box } from './barrel.js';\nexport function compute(): number { return sub(add(new Box().measure(), 2), 1); }\n",
    });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'c2');
    commits.push(git(repo, 'rev-parse', 'HEAD'));

    // Commit 3: delete shapes.ts (breaking barrel/app imports)
    rmSync(join(repo, 'src/shapes.ts'));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'c3');
    commits.push(git(repo, 'rev-parse', 'HEAD'));

    // Commit 4: restore shapes.ts without touching barrel.ts or app.ts
    writeFiles(repo, { 'src/shapes.ts': INITIAL_REPO['src/shapes.ts'] });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'c4');
    commits.push(git(repo, 'rev-parse', 'HEAD'));

    // Replay from commit 0 forward!
    git(repo, 'checkout', '-q', commits[0]);
    await buildAsync(repo, { onProgress: () => {} });

    for (let i = 1; i < commits.length; i++) {
      git(repo, 'checkout', '-q', commits[i]);
      const res = await buildIncrementalAsync(repo, undefined, { onProgress: () => {} });
      expect(res?.status).toBe('built');
      expect(readParitySnapshot(repo, false), `checkout commit ${i}`).toEqual(
        await cleanBuildSnapshot(repo, false),
      );
    }
  }, 120_000);

  it('rolls back the single transaction cleanly if an error occurs mid-sync', async () => {
    const repo = makeTempDir('mg-merkle-tx-');
    writeFiles(repo, INITIAL_REPO);
    await buildAsync(repo, { codeOnly: true, onProgress: () => {} });

    const beforeSnap = readParitySnapshot(repo, true);
    const dbBefore = openDb(join(repo, '.monomind', 'monograph.db'));
    const rootBefore = readMerkleRootHash(dbBefore);
    closeDb(dbBefore);

    writeFiles(repo, {
      'src/math.ts': `${INITIAL_REPO['src/math.ts']}export function broken() { return 1; }\n`,
    });

    // Inject an error via a SQLite trigger to prove the transaction rolls back atomically.
    const dbTrap = openDb(join(repo, '.monomind', 'monograph.db'));
    dbTrap.exec(
      "CREATE TRIGGER fail_merkle BEFORE UPDATE ON merkle_nodes BEGIN SELECT RAISE(ABORT, 'injected tx failure'); END;",
    );
    closeDb(dbTrap);

    await expect(
      buildIncrementalAsync(repo, [join(repo, 'src/math.ts')], {
        codeOnly: true,
        onProgress: () => {},
      }),
    ).rejects.toThrow('injected tx failure');

    const dbAfter = openDb(join(repo, '.monomind', 'monograph.db'));
    dbAfter.exec('DROP TRIGGER IF EXISTS fail_merkle');
    const rootAfter = readMerkleRootHash(dbAfter);
    closeDb(dbAfter);

    expect(rootAfter).toBe(rootBefore);
    expect(readParitySnapshot(repo, true)).toEqual(beforeSnap);
  }, 60_000);
});
