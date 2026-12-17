/** `monograph import-scip` (#891): reads the index, reports, and writes only when asked to. */
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAsync, closeDb, openDb } from '@monoes/monograph';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { importScipCommand } from '../commands/monograph-import-scip.js';
import { output } from '../output.js';
import type { CommandContext } from '../types.js';

const fixture = fileURLToPath(
  new URL('../../../monograph/__tests__/fixtures/scip/', import.meta.url),
);

let root: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cli-scip-'));
  cpSync(join(fixture, 'src'), join(root, 'src'), { recursive: true });
  cpSync(join(fixture, 'index.scip'), join(root, 'index.scip'));
  writeFileSync(join(root, 'broken.scip'), Buffer.from([0x12, 0x40, 1, 2]));
  await buildAsync(root, { codeOnly: true });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const run = (args: string[], flags: Record<string, unknown> = {}) =>
  importScipCommand.action!({
    args,
    flags: { _: [], path: root, ...flags },
    cwd: root,
    interactive: false,
  } as CommandContext);

/** Edges carrying a scip evidence entry. */
function marked(): number {
  const db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
  try {
    return (
      db.prepare(`SELECT COUNT(*) AS n FROM edges WHERE evidence LIKE '%"kind":"scip"%'`).get() as {
        n: number;
      }
    ).n;
  } finally {
    closeDb(db);
  }
}

describe('monomind monograph import-scip', () => {
  it('needs a file', async () => {
    expect(await run([])).toMatchObject({ success: false });
    expect(await run(['missing.scip'])).toMatchObject({ success: false });
  });

  it('writes nothing on a dry run', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(output, 'writeln').mockImplementation((l?: string) => {
      lines.push(l ?? '');
    });
    try {
      expect(await run(['index.scip'], { 'dry-run': true })).toEqual({ success: true });
    } finally {
      spy.mockRestore();
    }
    expect(lines.join('\n')).toContain('dry run, nothing written');
    expect(marked()).toBe(0);
  });

  it('refuses a file that is not an index, and writes nothing', async () => {
    expect(await run(['broken.scip'])).toMatchObject({ success: false, exitCode: 1 });
    expect(marked()).toBe(0);
  });

  it('marks the edges the index confirms', async () => {
    expect(await run(['index.scip'])).toEqual({ success: true });
    expect(marked()).toBe(5);
  });
});
