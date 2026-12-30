import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildAsync } from '../../../pipeline/orchestrator.js';
import { extractReExportSpecifiers } from '../../../pipeline/phases/cross-file.js';
import { detectSequelizeEntities } from '../../../pipeline/phases/orm-sequelize.js';
import { packageImports } from '../../../pipeline/phases/package-imports.js';
import { readPythonSource } from '../../../pipeline/phases/python-source.js';
import {
  extractFileHeader,
  extractLeadingComment,
  extractMarkdownBody,
  splitWords,
} from '../../../pipeline/phases/summaries.js';
import { indexTerms } from '../../../search/identifier-terms.js';

function timeMs(fn: () => void): number {
  const start = performance.now();
  fn();
  return performance.now() - start;
}

describe('linear-time source scanning on long lines and tokens', () => {
  it('detectSequelizeEntities stays linear on a 3 MB identifier run and still detects models', () => {
    const entities: Parameters<typeof detectSequelizeEntities>[3] = [];
    const entityNodes: Parameters<typeof detectSequelizeEntities>[4] = [];
    const fieldNodes: Parameters<typeof detectSequelizeEntities>[5] = [];
    const edges: Parameters<typeof detectSequelizeEntities>[6] = [];
    const valid = `
      class Account extends Model {}
      Account.init({ email: { type: DataTypes.STRING }, balance: DataTypes.INTEGER }, { sequelize });
    `;
    detectSequelizeEntities(
      valid,
      'src/account.ts',
      'typescript',
      entities,
      entityNodes,
      fieldNodes,
      edges,
    );
    expect(entities.map((e) => e.name)).toEqual(['Account']);
    expect(entities[0]?.fields.map((f) => f.name)).toEqual(['email', 'balance']);

    const longIdent = 'a'.repeat(3_000_000);
    const ms = timeMs(() => {
      detectSequelizeEntities(longIdent, 'src/big.ts', 'typescript', [], [], [], []);
    });
    expect(ms).toBeLessThan(1000);
  });

  it('packageImports stays linear on 3 MB Rust and Go inputs and preserves valid imports', () => {
    const known = new Set(['src/main.rs', 'src/util.rs', 'main.go', 'pkg/helper.go']);
    const rustValid = `use crate::util::run;\nuse serde::Deserialize as De;\n`;
    const rustMap = packageImports('/repo', 'src/main.rs', rustValid, known, () => undefined);
    expect(rustMap.get('run')?.file).toBe('src/util.rs');
    expect(rustMap.get('De')?.name).toBe('Deserialize');

    const rustLongIdent = `use ext::${'a'.repeat(3_000_000)}::leaf;`;
    expect(
      timeMs(() => {
        packageImports('/repo', 'src/main.rs', rustLongIdent, known, () => undefined);
      }),
    ).toBeLessThan(1000);

    const rustUnclosed = 'use foo::'.repeat(333_333);
    expect(
      timeMs(() => {
        packageImports('/repo', 'src/main.rs', rustUnclosed, known, () => undefined);
      }),
    ).toBeLessThan(1000);

    const goUnclosed = 'import ('.repeat(375_000);
    expect(
      timeMs(() => {
        packageImports('/repo', 'main.go', goUnclosed, known, () => undefined);
      }),
    ).toBeLessThan(1000);

    const carriageReturns = '\r'.repeat(100_000);
    const importer = `import "pkg"\n`;
    expect(
      timeMs(() => {
        packageImports('/repo', 'main.go', importer, known, () => carriageReturns);
      }),
    ).toBeLessThan(1000);

    const goValid = 'import (\n\n\t"pkg"\n)\n';
    const goMap = packageImports(
      '/repo',
      'main.go',
      goValid,
      known,
      () => '\n\n  package helper\n',
    );
    expect(goMap.get('helper')?.file).toBe('pkg/helper.go');

    const goBlankLines = `import (${'\n'.repeat(100_000)})`;
    expect(
      timeMs(() => {
        packageImports('/repo', 'main.go', goBlankLines, known, () => undefined);
      }),
    ).toBeLessThan(1000);

    const goPackageBlankLines = '\n'.repeat(100_000);
    expect(
      timeMs(() => {
        packageImports('/repo', 'main.go', 'import "pkg"', known, () => goPackageBlankLines);
      }),
    ).toBeLessThan(1000);
  });

  it('readPythonSource stays linear on long dot, space, for-line, and nested bracket runs', () => {
    const valid = [
      'from ..pkg.mod import alpha as a, beta',
      'def run(x: dict[str, list[int]], y=(1, 2), *args, **kwargs):',
      '    local_val: int = 1',
      '    for item in items:',
      '        pass',
      '    async for k, v in pairs:',
      '        pass',
    ].join('\n');
    const parsed = readPythonSource(valid);
    expect(parsed.imports).toEqual([
      { local: 'a', module: '..pkg.mod', name: 'alpha' },
      { local: 'beta', module: '..pkg.mod', name: 'beta' },
    ]);
    expect(parsed.functions[0]?.names.has('x')).toBe(true);
    expect(parsed.functions[0]?.names.has('y')).toBe(true);
    expect(parsed.functions[0]?.names.has('args')).toBe(true);
    expect(parsed.functions[0]?.names.has('kwargs')).toBe(true);
    expect(parsed.functions[0]?.names.has('local_val')).toBe(true);
    expect(parsed.functions[0]?.names.has('item')).toBe(true);
    expect(parsed.functions[0]?.names.has('k')).toBe(true);
    expect(parsed.functions[0]?.names.has('v')).toBe(true);

    expect(
      timeMs(() => {
        readPythonSource(`from ${'.'.repeat(3_000_000)} x\n`);
      }),
    ).toBeLessThan(1000);

    expect(
      timeMs(() => {
        readPythonSource(`a${' '.repeat(3_000_000)}!\n`);
      }),
    ).toBeLessThan(1000);

    expect(
      timeMs(() => {
        readPythonSource(`for a${' '.repeat(200_000)}x\n`);
      }),
    ).toBeLessThan(1000);

    expect(
      timeMs(() => {
        readPythonSource(`def f(${' '.repeat(200_000)}!):\n  pass\n`);
      }),
    ).toBeLessThan(1000);

    expect(
      timeMs(() => {
        readPythonSource(`def f(${'('.repeat(50_000)}${')'.repeat(50_000)}):\n  pass\n`);
      }),
    ).toBeLessThan(1000);
  });

  it('summaries and identifier term splitting stay linear on 3 MB tokens and unclosed markers', () => {
    expect(splitWords('HTMLParser')).toBe('HTML Parser');
    expect(splitWords('pickAgents.ts')).toBe('pick Agents');
    expect(indexTerms('HTMLParser')).toBe('htmlparser html parser');

    expect(timeMs(() => splitWords('A'.repeat(3_000_000)))).toBeLessThan(1000);
    expect(timeMs(() => indexTerms('A'.repeat(3_000_000)))).toBeLessThan(1000);
    expect(timeMs(() => extractFileHeader([`// ${'@a{'.repeat(1_000_000)}`]))).toBeLessThan(1000);
    expect(timeMs(() => extractMarkdownBody(['<!--'.repeat(750_000)]))).toBeLessThan(1000);
    expect(timeMs(() => extractMarkdownBody(['[x]('.repeat(750_000)]))).toBeLessThan(1000);

    const manyComments = [...Array(30_000).fill('// note'), 'export function f() {}'];
    expect(timeMs(() => extractLeadingComment(manyComments, manyComments.length))).toBeLessThan(
      500,
    );
  });

  it('re-export scanning stays linear on unclosed blocks and shared closing braces', () => {
    const valid = [
      `export { foo, bar } from './a.js';`,
      `export { localOnly };`,
      `export { baz } from './c.js';`,
      `export * from './b.js';`,
    ].join('\n');
    expect(extractReExportSpecifiers(valid)).toEqual(['./a.js', './c.js', './b.js']);

    const unclosed = `${'export { '.repeat(333_333)}\nexport * from './tail.js';\n`;
    let found: string[] = [];
    const ms = timeMs(() => {
      found = extractReExportSpecifiers(unclosed);
    });
    expect(found).toEqual(['./tail.js']);
    expect(ms).toBeLessThan(1000);

    const sharedBrace = `${'export {'.repeat(25_000)}}${' '.repeat(200_000)}\nexport { ok } from './after.js';\n`;
    let afterFound: string[] = [];
    const sharedMs = timeMs(() => {
      afterFound = extractReExportSpecifiers(sharedBrace);
    });
    expect(afterFound).toEqual(['./after.js']);
    expect(sharedMs).toBeLessThan(1000);
  });

  it('buildAsync completes quickly on 3 MB crafted TypeScript and Markdown files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'linear-build-3mb-'));
    try {
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(
        join(dir, 'src', 'big.ts'),
        `export function keep() { return 1; }\nconst longIdent = ${'a'.repeat(3_000_000)};\n`,
      );
      writeFileSync(join(dir, 'big.md'), `${'<!--'.repeat(750_000)}\n`);

      const started = performance.now();
      const result = await buildAsync(dir, {
        force: true,
        maxFileSizeBytes: 4 * 1024 * 1024,
      });
      const elapsed = performance.now() - started;

      expect(result.status).toBe('built');
      expect(elapsed).toBeLessThan(5000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
});
