import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runContextHooks } from '../context/hook-text.js';
import { buildContextReport } from '../context/report.js';

describe('context report blind-spot fixes', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mm-ctx-blindspot-'));
    mkdirSync(join(dir, '.claude'), { recursive: true });
    mkdirSync(join(dir, '.monomind', 'memory'), { recursive: true });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports wire MCP token overhead (outputSchema/annotations) in mcpSchemas.note', async () => {
    writeFileSync(join(dir, 'CLAUDE.md'), '# Test\n');
    writeFileSync(
      join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { monomind: { command: 'node', args: [] } } }),
    );
    const report = await buildContextReport({
      projectDir: dir,
      hosts: ['claude'],
      user: false,
      runHooks: false,
    });
    const mcp = report.hosts[0]!.sources.mcpSchemas;
    expect(mcp.tokens).toBeGreaterThan(0);
    expect(mcp.note).toMatch(/wire tok/i);
  });

  it('runContextHooks copies .monomind/agent-runtimes.json and measures PreToolUse hooks', () => {
    writeFileSync(
      join(dir, '.monomind', 'agent-runtimes.json'),
      JSON.stringify({
        v: 1,
        agents: [{ id: 'codex', installed: true, execution_supported: true }],
      }),
    );
    writeFileSync(
      join(dir, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: 'command',
                  command:
                    "node -e \"const fs=require('fs'); console.log(fs.existsSync('.monomind/agent-runtimes.json') ? 'HAS_RT' : 'NO_RT')\"",
                },
              ],
            },
          ],
          PreToolUse: [
            {
              matcher: 'Grep|Glob',
              hooks: [
                {
                  type: 'command',
                  command:
                    "node -e \"console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',additionalContext:'[MONOGRAPH_HINT] foo'}}))\"",
                },
              ],
            },
          ],
        },
      }),
    );

    const runs = runContextHooks(dir);
    const startRun = runs.find((r) => r.event === 'SessionStart');
    expect(startRun?.text.trim()).toBe('HAS_RT');
    const preRun = runs.find((r) => r.event === 'PreToolUse');
    expect(preRun?.text).toContain('[MONOGRAPH_HINT] foo');
  });
});
