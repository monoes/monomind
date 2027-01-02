/** `monograph build --compiler` (#891): opt-in TypeScript compiler pass. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { closeDb, openDb } from '@monoes/monograph';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadAllCommands } from '../commands/index.js';
import { buildCommand } from '../commands/monograph-build.js';
import { CommandParser } from '../parser.js';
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
  it('defaults off, persists --compiler across plain builds and edits, and turns off with --no-compiler', async () => {
    expect(await runBuild()).toEqual({ success: true });
    expect(compilerEdgeCount()).toBe(0);

    expect(await runBuild({ compiler: true })).toEqual({ success: true });
    const count = compilerEdgeCount();
    expect(count).toBeGreaterThan(0);

    // Plain build without --compiler keeps the persisted opt-in
    expect(await runBuild()).toEqual({ success: true });
    expect(compilerEdgeCount()).toBe(count);

    // Editing a file and running a plain build still keeps compiler edges
    const mainPath = join(root, 'src/main.ts');
    writeFileSync(mainPath, `${readFileSync(mainPath, 'utf8')}// edit\n`);
    expect(await runBuild()).toEqual({ success: true });
    expect(compilerEdgeCount()).toBe(count);

    // --no-compiler parses to false and disables compiler resolution
    const parser = new CommandParser({ allowUnknownFlags: true });
    for (const cmd of await loadAllCommands()) parser.registerCommand(cmd);
    expect(parser.parse(['monograph', 'build']).flags.compiler).toBeUndefined();
    expect(parser.parse(['monograph', 'build', '--no-compiler']).flags.compiler).toBe(false);

    expect(await runBuild({ compiler: false })).toEqual({ success: true });
    expect(compilerEdgeCount()).toBe(0);
  }, 60_000);

  it('documents measured peak process-tree memory and --no-compiler in option help text', () => {
    const opt = buildCommand.options?.find((o) => o.name === 'compiler');
    expect(opt?.description).toMatch(/2\.48\s*GB/);
    expect(opt?.description).toContain('--no-compiler');
  });
});
