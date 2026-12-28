import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_BIN = join(REPO_ROOT, 'packages/@monomind/cli/bin/cli.js');
const DOC_PATH = join(REPO_ROOT, 'doc/getting-started.md');

function tempEnv(): { home: string; env: NodeJS.ProcessEnv } {
  const home = mkdtempSync(join(tmpdir(), 'mm-gs-home-'));
  return {
    home,
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local/share'),
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_STATE_HOME: join(home, '.local/state'),
      MONOMIND_OFFLINE: '1',
      MONOMIND_NO_AUTO_INSTALL: '1',
      NO_COLOR: '1',
    },
  };
}

function extractVerifySample(markdown: string): string {
  const section = markdown.split('## Step 4: Verify the install')[1]?.split('## Step 5:')[0] ?? '';
  const match = section.match(/You should see:\s*\n\s*```\n([\s\S]*?)\n```/);
  if (!match)
    throw new Error('Could not find Step 4 verify sample block in doc/getting-started.md');
  return match[1];
}

describe('doc/getting-started.md mcp verify sample', () => {
  it('uses the mcp-tools-default marker and matches `monomind mcp verify` in a scratch init', () => {
    const doc = readFileSync(DOC_PATH, 'utf8');
    const rawSample = extractVerifySample(doc);
    expect(rawSample).toContain('<!-- doc-count:mcp-tools-default -->');

    const expected = rawSample
      .replace(/<!-- \/doc-count:[^>]+ -->|<!-- doc-count:[^>]+ -->/g, '')
      .trim();

    const { env } = tempEnv();
    const projectDir = mkdtempSync(join(tmpdir(), 'mm-gs-proj-'));

    execFileSync(
      process.execPath,
      [
        CLI_BIN,
        'init',
        '--project',
        projectDir,
        '--yes',
        '--no-graph',
        '--no-watch',
        '--no-install',
        '--target',
        'claude',
      ],
      { cwd: REPO_ROOT, env, stdio: 'pipe' },
    );

    const actualRaw = execFileSync(process.execPath, [CLI_BIN, 'mcp', 'verify'], {
      cwd: projectDir,
      env,
      encoding: 'utf8',
    });

    const actual = actualRaw
      .split('\n')
      .filter((line) => !line.startsWith('offline mode:'))
      .join('\n')
      .trim();

    expect(actual).toBe(expected);
  });
});
