// `cleanup --data --force` pruned a renamed or moved project's store because its
// old directory was gone, destroying what `memory relink` could recover. A
// store that still holds entries now needs --purge-data.

import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupCommand } from '../commands/cleanup.js';
import { output } from '../output.js';
import type { CommandContext } from '../types.js';
import { mkdtempSync } from './tmp-track.js';

const Database = createRequire(import.meta.url)('better-sqlite3');

let home: string;
let base: string;
let printed: string[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cleanup-data-home-'));
  base = join(home, '.monomind', 'projects');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  printed = [];
  vi.spyOn(output, 'writeln').mockImplementation((text = '') => {
    printed.push(String(text));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function database(file: string, entries: number): void {
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  db.exec('CREATE TABLE memory_entries (key TEXT)');
  for (let i = 0; i < entries; i++) {
    db.prepare('INSERT INTO memory_entries (key) VALUES (?)').run(`k${i}`);
  }
  db.close();
}

/** A project store whose origin was renamed away. */
function orphan(name: string): { dir: string; origin: string } {
  const dir = join(base, name);
  const origin = join(home, 'renamed-away', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'origin.json'), JSON.stringify({ path: origin }));
  return { dir, origin };
}

async function cleanup(flags: Record<string, unknown>) {
  printed.length = 0;
  const result = await cleanupCommand.action?.({
    args: [],
    flags: { data: true, ...flags },
    cwd: home,
    interactive: false,
  } as unknown as CommandContext);
  return { result, text: printed.join('\n') };
}

describe('cleanup --data and stores that hold entries', () => {
  it.each([{}, { force: true }])('keeps one and says how to recover it (%o)', async (flags) => {
    const { dir, origin } = orphan('moved');
    database(join(dir, 'lancedb', 'memory.db'), 2);

    const { result, text } = await cleanup(flags);

    expect(result?.success).toBe(true);
    expect(existsSync(join(dir, 'lancedb', 'memory.db'))).toBe(true);
    expect(text).toContain(dir);
    expect(text).toContain(origin);
    expect(text).toContain('2 entries');
    expect(text).toContain('monomind memory relink');
    expect(text).toContain('--purge-data');
    expect(text).not.toContain(`would remove: ${dir}`);
    expect(text).not.toContain(`removing: ${dir}`);
  });

  it('previews, then deletes, with --purge-data', async () => {
    const { dir, origin } = orphan('moved');
    database(join(dir, 'lancedb', 'memory.db'), 1);

    const preview = await cleanup({ 'purge-data': true });
    expect(preview.text).toContain(`would remove: ${dir}`);
    expect(preview.text).toContain(origin);
    expect(preview.text).toContain('1 entry');
    expect(preview.text).toContain('monomind memory relink');
    expect(existsSync(dir)).toBe(true);

    await cleanup({ force: true, 'purge-data': true });
    expect(existsSync(dir)).toBe(false);
  });

  it('removes an orphaned store with no entries with --force alone', async () => {
    const empty = orphan('empty');
    database(join(empty.dir, 'lancedb', 'memory.db'), 0);
    const bare = orphan('bare');

    const preview = await cleanup({});
    expect(preview.text).toContain(`would remove: ${empty.dir}`);
    expect(preview.text).toContain('0 entries');

    await cleanup({ force: true });
    expect(existsSync(empty.dir)).toBe(false);
    expect(existsSync(bare.dir)).toBe(false);
  });

  it('keeps a database it cannot count', async () => {
    const { dir } = orphan('damaged');
    mkdirSync(join(dir, 'lancedb'), { recursive: true });
    writeFileSync(join(dir, 'lancedb', 'memory.db'), 'not a database, but maybe recoverable');

    const { text } = await cleanup({ force: true });

    expect(existsSync(join(dir, 'lancedb', 'memory.db'))).toBe(true);
    expect(text).toContain('cannot be counted');
  });

  it('keeps entries in an older store layout (memory.db beside origin.json)', async () => {
    const { dir } = orphan('legacy');
    database(join(dir, 'memory.db'), 3);

    const { text } = await cleanup({ force: true });

    expect(existsSync(join(dir, 'memory.db'))).toBe(true);
    expect(text).toContain('3 entries');
  });

  it('keeps LanceDB data, which it cannot count, until --purge-data', async () => {
    const { dir } = orphan('lance');
    const data = join(dir, 'lancedb', 'default.lance');
    mkdirSync(data, { recursive: true });

    const { text } = await cleanup({ force: true });
    expect(existsSync(data)).toBe(true);
    expect(text).toContain('LanceDB');

    await cleanup({ force: true, 'purge-data': true });
    expect(existsSync(dir)).toBe(false);
  });

  it('--aggressive does not delete entries of a store with no origin marker', async () => {
    const dir = join(base, 'unmarked');
    database(join(dir, 'lancedb', 'memory.db'), 4);
    const old = new Date(Date.now() - 90 * 86_400_000);
    utimesSync(dir, old, old);

    const { text } = await cleanup({ force: true, aggressive: true });

    expect(existsSync(dir)).toBe(true);
    expect(text).toContain('origin: unknown');
    expect(text).toContain('4 entries');
  });

  it('an explicit --dry-run keeps a --purge-data run a preview', async () => {
    const { dir } = orphan('moved');
    database(join(dir, 'lancedb', 'memory.db'), 1);

    await cleanup({ force: true, 'purge-data': true, dryRun: true });

    expect(existsSync(dir)).toBe(true);
  });
});
