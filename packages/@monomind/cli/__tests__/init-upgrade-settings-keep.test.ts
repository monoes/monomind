/**
 * `init upgrade --settings` keeps an existing settings.json it cannot read or
 * merge (over the size limit, not valid JSON, not an object): the file is left
 * byte-for-byte, backed up when it could be read, and a warning is reported.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_EXEC_FILE_BYTES } from '../src/init/shared.js';
import { executeUpgrade } from '../src/init/upgrade.js';

let home: string;
let dir: string;
let savedHome: string | undefined;
const settingsPath = () => join(dir, '.claude', 'settings.json');
const write = (content: string | Buffer) => {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(settingsPath(), content);
};
const settingsBackups = () => {
  const root = join(dir, '.monomind', 'backups');
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .map((run) => join(root, run, '.claude', 'settings.json'))
    .filter(existsSync);
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'upgrade-keep-home-'));
  dir = mkdtempSync(join(tmpdir(), 'upgrade-keep-proj-'));
  savedHome = process.env.HOME;
  process.env.HOME = home;
});
afterEach(() => {
  process.env.HOME = savedHome;
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe('executeUpgrade --settings keeps a settings.json it cannot merge', () => {
  it('leaves an oversized file as it is and warns', async () => {
    const big = Buffer.alloc(MAX_EXEC_FILE_BYTES + 1, ' ');
    big.write('{"model":"opus"}');
    write(big);
    const result = await executeUpgrade(dir, true);
    expect(readFileSync(settingsPath()).equals(big)).toBe(true);
    expect(result.created).not.toContain('.claude/settings.json');
    expect(result.warnings?.some((w) => w.startsWith('.claude/settings.json'))).toBe(true);
  });

  it('leaves a file that is not valid JSON as it is, backs it up and warns', async () => {
    const corrupt = '{ "model": "opus", ';
    write(corrupt);
    const result = await executeUpgrade(dir, true);
    expect(readFileSync(settingsPath(), 'utf-8')).toBe(corrupt);
    expect(result.created).not.toContain('.claude/settings.json');
    expect(result.warnings?.some((w) => w.includes('could not be merged'))).toBe(true);
    expect(settingsBackups().map((b) => readFileSync(b, 'utf-8'))).toContain(corrupt);
  });

  it('leaves a JSON array as it is and warns', async () => {
    write('[1, 2]');
    const result = await executeUpgrade(dir, true);
    expect(readFileSync(settingsPath(), 'utf-8')).toBe('[1, 2]');
    expect(result.warnings?.some((w) => w.includes('could not be merged'))).toBe(true);
  });
});
