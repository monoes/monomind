// #884: communities are named after where they live and their central symbol,
// not `community-43(sym_mkdtempsync_4215)`, and the report leaves out the
// ones too small to group anything.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { labelCommunities } from '../../../src/pipeline/phases/community-labels.js';
import { generateGraphReport } from '../../../src/reporting/graph-report.js';
import { closeDb, openDb } from '../../../src/storage/db.js';
import { insertNode } from '../../../src/storage/node-store.js';

const node = (id: string, label: string, name: string, filePath: string) => ({
  id,
  label,
  name,
  filePath,
});

function label(
  groups: Array<Array<ReturnType<typeof node> & { degree: number }>>,
): Map<number, string> {
  const nodes = new Map(groups.flat().map((n) => [n.id, n]));
  const memberships = new Map(groups.flatMap((g, i) => g.map((n) => [n.id, i] as const)));
  return labelCommunities(memberships, nodes, (id) => nodes.get(id)?.degree ?? 0);
}

describe('labelCommunities', () => {
  it('uses the common directory and the central production symbol', () => {
    const labels = label([
      [
        { ...node('f', 'File', 'daemon.ts', 'pkg/src/orgrt/daemon.ts'), degree: 99 },
        { ...node('p', 'Process', 'start', 'pkg/src/orgrt/daemon.ts'), degree: 90 },
        { ...node('t', 'Function', 'makeTmp', 'pkg/src/__tests__/tmp.ts'), degree: 80 },
        { ...node('a', 'Function', '() => {', 'pkg/src/orgrt/daemon.ts'), degree: 70 },
        { ...node('c', 'Class', 'OrgDaemon', 'pkg/src/orgrt/daemon.ts'), degree: 10 },
        { ...node('m', 'Method', 'stop', 'pkg/src/orgrt/daemon.ts'), degree: 2 },
      ],
    ]);
    expect(labels.get(0)).toBe('src/orgrt: OrgDaemon');
  });

  it('falls back to a file or a heading, and keeps labels unique', () => {
    const labels = label([
      [
        { ...node('a1', 'Function', 'run', 'src/a.ts'), degree: 5 },
        { ...node('a2', 'Function', 'x', 'src/a.ts'), degree: 1 },
        { ...node('a3', 'Function', 'y', 'src/a.ts'), degree: 1 },
      ],
      [{ ...node('b1', 'Function', 'run', 'src/b.ts'), degree: 5 }],
      [{ ...node('d', 'Section', 'Install\n  guide', 'README.md'), degree: 1 }],
      [{ ...node('f', 'File', 'empty.ts', 'lib/empty.ts'), degree: 1 }],
    ]);
    expect(labels.get(0)).toBe('src: run');
    expect(labels.get(1)).toBe('src: run (1)');
    expect(labels.get(2)).toBe('Install guide');
    expect(labels.get(3)).toBe('lib: empty.ts');
  });

  it('names a community of unknown nodes by its number', () => {
    const labels = labelCommunities(new Map([['gone', 7]]), new Map(), () => 0);
    expect(labels.get(7)).toBe('community-7');
  });
});

describe('graph report communities', () => {
  it('lists communities of 3 or more and counts the rest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mg-report-communities-'));
    const db = openDb(join(dir, 'g.db'));
    try {
      const sizes = [3, 2, 1];
      sizes.forEach((size, c) => {
        db.prepare(
          'INSERT INTO communities (id, label, size, cohesion_score) VALUES (?, ?, ?, 1)',
        ).run(c, `group${c}`, size);
        for (let i = 0; i < size; i++) {
          insertNode(db, {
            id: `n${c}_${i}`,
            label: 'Function',
            name: `fn${c}_${i}`,
            normLabel: `fn${c}_${i}`,
            filePath: 'src/a.ts',
            communityId: c,
            isExported: false,
          });
        }
      });
      const { markdown } = generateGraphReport(db, dir);
      expect(markdown).toContain('**group0**');
      expect(markdown).not.toContain('**group1**');
      expect(markdown).not.toContain('**group2**');
      expect(markdown).toContain('2 communities with fewer than 3 members not listed');
    } finally {
      closeDb(db);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
