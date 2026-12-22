/**
 * Both statusline.cjs variants (the static helper and the init-generated one)
 * take model, session cost and context % from the host's stdin JSON.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateStatuslineScript } from '../src/init/statusline-generator.js';
import { DEFAULT_INIT_OPTIONS } from '../src/init/types.js';

const STATIC = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../.claude/helpers/statusline.cjs',
);
const HOST = JSON.stringify({
  model: { id: 'claude-opus-9-9', display_name: 'Opus 9.9' },
  cost: { total_cost_usd: 4.56 },
  context_window: { used_percentage: 37 },
});

describe.each(['static', 'generated'])('%s statusline: host stdin', (variant) => {
  let dir: string;
  let script: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sl-stdin-'));
    mkdirSync(join(dir, '.monomind'), { recursive: true });
    script = STATIC;
    if (variant === 'generated') {
      script = join(dir, 'statusline.cjs');
      writeFileSync(script, generateStatuslineScript(DEFAULT_INIT_OPTIONS));
    }
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(input: string, ...args: string[]): string {
    return execFileSync(process.execPath, [script, ...args], {
      cwd: dir,
      input,
      encoding: 'utf8',
      env: { ...process.env, HOME: dir, CLAUDE_PROJECT_DIR: dir },
    });
  }

  it.each(['--single-line', '--toggle', undefined])('shows the host figures (%s)', (flag) => {
    const out = run(HOST, ...(flag ? [flag] : []));
    expect(out).toContain('Opus 9.9');
    expect(out).toContain('$4.56');
    expect(out).toContain('ctx 37%');
  });

  it('reports them in --json', () => {
    const json = JSON.parse(run(HOST, '--json'));
    expect(json.user.modelName).toBe('Opus 9.9');
    expect(json.system.contextPct).toBe(37);
    expect(json.sessionCostUsd).toBe(4.56);
  });

  it('renders without them on empty, invalid or partial input', () => {
    for (const input of ['', 'not json', 'null', '{"context_window":{"used_percentage":null}}']) {
      const out = run(input, '--single-line');
      expect(out).toContain('Monomind');
      expect(out).not.toContain('ctx ');
      expect(out).not.toContain('undefined');
    }
  });
});
