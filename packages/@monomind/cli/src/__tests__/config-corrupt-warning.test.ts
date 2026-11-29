/**
 * A corrupt monomind.config.json is not silently ignored: the start-up load
 * and `config get` print ONE stderr warning naming the file.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCliConfig } from '../cli-startup.js';
import { configCommand } from '../commands/config.js';
import { type OutputFormatter, output } from '../output.js';
import type { CommandContext } from '../types.js';

describe('corrupt config warning', () => {
  let dir: string;
  let originalCwd: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'config-corrupt-i2-'));
    originalCwd = process.cwd();
    process.chdir(dir);
  });
  afterEach(() => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('warns once on stderr across start-up load and config get', async () => {
    const file = join(dir, 'monomind.config.json');
    writeFileSync(file, '{ broken', 'utf-8');
    const warnings: string[] = [];
    vi.spyOn(output, 'printWarning').mockImplementation((m: string) => {
      warnings.push(m);
    });
    vi.spyOn(output, 'writeln').mockImplementation(() => {});
    vi.spyOn(output, 'printTable').mockImplementation(() => {});

    expect(await loadCliConfig(undefined, output as OutputFormatter)).toBeUndefined();
    const get = configCommand.subcommands?.find((sc) => sc.name === 'get');
    const ctx = { args: [], flags: {}, cwd: dir, interactive: false } as unknown as CommandContext;
    await get?.action?.(ctx);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(file);
  });
});
