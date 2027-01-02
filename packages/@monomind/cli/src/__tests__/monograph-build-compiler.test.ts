/** `monograph build --compiler` (#891): opt-in TypeScript compiler pass. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { closeDb, openDb } from '@monoes/monograph';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildCommand } from '../commands/monograph-build.js';
import type { CommandContext } from '../types.js';

const FILES: Record<string, string> = {
  'src/lib.ts': `export class Widget {
  render(): string {
    return 'ok';
  }
}
export function createWidget(): Widget {
  return new Widget();
}
`,
  'src/main.ts': `import { createWidget } from './lib.js';
export function start(): string {
  return createWidget().render();
}
`,
};

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'cli-compiler-'));
  for (const [rel, src] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), src);
  }
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const runBuild = (flags: Record<string, unknown> = {}) =>
  buildCommand.action!({
    args: [],
    flags: { _: [], path: root, 'code-only': true, ...flags },
    cwd: root,
    interactive: false,
  } as CommandContext);

function compilerEdgeCount(): number {
  const db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
  try {
    return (
      db
        .prepare(`SELECT COUNT(*) AS n FROM edges WHERE evidence LIKE '%"kind":"compiler"%'`)
        .get() as { n: number }
    ).n;
  } finally {
    closeDb(db);
  }
}

describe('monomind monograph build --compiler', () => {
  it('leaves compiler edges at 0 by default and populates them when --compiler is passed', async () => {
    expect(await runBuild()).toEqual({ success: true });
    expect(compilerEdgeCount()).toBe(0);

    expect(await runBuild({ compiler: true })).toEqual({ success: true });
    expect(compilerEdgeCount()).toBeGreaterThan(0);
  });
});
