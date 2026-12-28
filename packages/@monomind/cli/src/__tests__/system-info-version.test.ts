import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { systemInfoTool } from '../mcp-tools/system-tools-info.js';

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXPECTED_VERSION = (
  JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8')) as { version: string }
).version;

describe('system_info version matches package.json', () => {
  it('reports package.json version from source', async () => {
    const info = (await systemInfoTool.handler({}, undefined)) as { version: string };
    expect(info.version).toBe(EXPECTED_VERSION);
  });

  it('reports package.json version from compiled dist', async () => {
    const distFile = join(PKG_DIR, 'dist', 'src', 'mcp-tools', 'system-tools-info.js');
    expect(existsSync(distFile)).toBe(true);
    const mod = (await import(pathToFileURL(distFile).href)) as {
      systemInfoTool: { handler: (input: Record<string, unknown>) => Promise<{ version: string }> };
    };
    const info = await mod.systemInfoTool.handler({});
    expect(info.version).toBe(EXPECTED_VERSION);
  });
});
