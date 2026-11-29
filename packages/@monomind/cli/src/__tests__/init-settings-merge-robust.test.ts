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
import { MONOMIND_DENY_RULES } from '../init/settings-generator.js';
import { MAX_EXEC_FILE_BYTES } from '../init/shared.js';
import { DEFAULT_INIT_OPTIONS, detectPlatform, type InitResult } from '../init/types.js';
import { writeSettings } from '../init/write-settings.js';

function freshResult(): InitResult {
  return {
    success: true,
    platform: detectPlatform(),
    created: { directories: [], files: [] },
    updated: [],
    skipped: [],
    removed: [],
    errors: [],
    summary: { skillsCount: 0, commandsCount: 0, agentsCount: 0, hooksEnabled: 0 },
  };
}

/** Every file under `dir`, recursively. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
}

describe('writeSettings keeps an existing settings.json it cannot merge', () => {
  let projectDir: string;
  let settingsPath: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), 'monomind-settings-robust-'));
    mkdirSync(join(projectDir, '.claude'), { recursive: true });
    settingsPath = join(projectDir, '.claude', 'settings.json');
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it('a prompt-type hook and unknown keys survive --force', async () => {
    const prompt = { type: 'prompt', prompt: 'Check that the work is finished.' };
    writeFileSync(
      settingsPath,
      JSON.stringify({
        model: 'opus',
        customKey: { a: 1 },
        permissions: { allow: ['Bash(ls)'] },
        hooks: { Stop: [{ hooks: [prompt] }] },
      }),
    );

    const result = freshResult();
    await writeSettings(
      projectDir,
      { ...DEFAULT_INIT_OPTIONS, targetDir: projectDir, force: true },
      result,
    );

    const after = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    expect(after.model).toBe('opus');
    expect(after.customKey).toEqual({ a: 1 });
    expect(after.permissions.allow).toContain('Bash(ls)');
    const stopHooks = after.hooks.Stop.flatMap((g: { hooks?: unknown[] }) => g.hooks ?? []);
    expect(stopHooks).toContainEqual(prompt);
  });

  it('tolerates a permissions.allow that is not a list', async () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({ model: 'opus', permissions: { allow: 'Bash(ls)' } }),
    );

    const result = freshResult();
    await writeSettings(
      projectDir,
      { ...DEFAULT_INIT_OPTIONS, targetDir: projectDir, force: true },
      result,
    );

    const after = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    expect(after.model).toBe('opus');
    expect(after.permissions.allow).toBe('Bash(ls)');
    expect(result.warnings?.some((w) => w.includes('permissions.allow'))).toBe(true);
  });

  it('a corrupt file is kept byte-for-byte, backed up and reported', async () => {
    const corrupt = '{\n  "model": "opus",\n  "permissions": { "allow": ["Bash(ls)",] },\n}\n';
    writeFileSync(settingsPath, corrupt);

    const result = freshResult();
    await writeSettings(
      projectDir,
      { ...DEFAULT_INIT_OPTIONS, targetDir: projectDir, force: true },
      result,
    );

    expect(readFileSync(settingsPath, 'utf-8')).toBe(corrupt);
    const backups = filesUnder(join(projectDir, '.monomind', 'backups'));
    expect(backups.some((f) => readFileSync(f, 'utf-8') === corrupt)).toBe(true);
    expect(result.warnings?.some((w) => w.includes('.claude/settings.json'))).toBe(true);
    expect(result.created.files).not.toContain('.claude/settings.json');
  });

  it('never overwrites an existing file over the size limit', async () => {
    const big = JSON.stringify({ model: 'opus', pad: 'x'.repeat(MAX_EXEC_FILE_BYTES) });
    writeFileSync(settingsPath, big);

    const result = freshResult();
    await writeSettings(
      projectDir,
      { ...DEFAULT_INIT_OPTIONS, targetDir: projectDir, force: true },
      result,
    );

    expect(readFileSync(settingsPath, 'utf-8')).toBe(big);
    expect(result.skipped).toContain('.claude/settings.json');
    expect(result.warnings?.some((w) => w.includes('.claude/settings.json'))).toBe(true);
  });

  it('merges the generated deny rules into an existing file, once', async () => {
    const own = ['Bash(curl *)', MONOMIND_DENY_RULES[2]];
    writeFileSync(settingsPath, JSON.stringify({ permissions: { deny: own } }));
    const options = { ...DEFAULT_INIT_OPTIONS, targetDir: projectDir };

    await writeSettings(projectDir, options, freshResult());
    const once = readFileSync(settingsPath, 'utf-8');
    expect(JSON.parse(once).permissions.deny).toEqual([
      ...own,
      ...MONOMIND_DENY_RULES.filter((r) => !own.includes(r)),
    ]);

    await writeSettings(projectDir, options, freshResult());
    expect(readFileSync(settingsPath, 'utf-8')).toBe(once);
  });
});
