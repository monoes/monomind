// #723 fair graph measurement: per-arm env on the agent turn, the MCP pin check, the MCP
// server warm-up (against a fake offline server) and what the report records about graph
// tool use. Nothing here spawns an agent, reaches the network or spends money.
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from '../../../packages/@monomind/cli/src/__tests__/tmp-track.js';
// @ts-expect-error plain .mjs helper without type declarations
import { checkMcpPin, execArgs, mcpPin, parseExecOutput, summarizeRuns } from './lib.mjs';
// @ts-expect-error plain .mjs helper without type declarations
import { probeMcpServer } from './warmup.mjs';

const AB = dirname(fileURLToPath(import.meta.url));
type Arm = { settings: string; setup: string[][]; env?: Record<string, string> };
const arms = JSON.parse(readFileSync(join(AB, 'arms.json'), 'utf8')).arms as Record<string, Arm>;

const envFlags = (argv: string[]) => argv.filter((_, i) => argv[i - 1] === '--env');
const turn = {
  cli: '/cli.js',
  runtime: 'claude',
  model: 'm',
  prompt: 'p',
  ws: '/ws',
  maxTurns: 40,
  timeoutS: 900,
  budgetUsd: 0.5,
};

describe('execArgs', () => {
  it('builds the agent exec turn and passes the arm env with --env', () => {
    const argv = execArgs({
      ...turn,
      arm: { settings: 'project', env: { ENABLE_TOOL_SEARCH: 'false', B: 'x=y' } },
    });
    expect(argv.slice(0, 3)).toEqual(['/cli.js', 'agent', 'exec']);
    expect(argv.join(' ')).toContain('--settings project');
    expect(argv.join(' ')).toContain('--budget-usd 0.5000');
    expect(argv.join(' ')).toContain('--timeout 900s');
    expect(envFlags(argv)).toEqual(['ENABLE_TOOL_SEARCH=false', 'B=x=y']);
    expect(argv).not.toContain('--system-file');
  });

  it('adds the claude config dir to the turn env only when given', () => {
    expect(envFlags(execArgs({ ...turn, arm: { settings: 'none' } }))).toEqual([]);
    expect(
      envFlags(execArgs({ ...turn, arm: { settings: 'none' }, claudeConfigDir: '/c' })),
    ).toEqual(['CLAUDE_CONFIG_DIR=/c']);
  });
});

describe('graph arms (arms.json)', () => {
  it('forces tool visibility in the -visible arms only, with the same setup as their base arm', () => {
    for (const base of ['lean-graph', 'full']) {
      const visible = arms[`${base}-visible`];
      expect(visible.setup).toEqual(arms[base].setup);
      expect(visible.settings).toBe(arms[base].settings);
      expect(visible.env).toEqual({ ...arms[base].env, ENABLE_TOOL_SEARCH: 'false' });
      expect(arms[base].env).not.toHaveProperty('ENABLE_TOOL_SEARCH');
    }
  });

  it('keeps account connectors out of every project arm and waits for the MCP server', () => {
    for (const [id, arm] of Object.entries(arms)) {
      if (arm.settings === 'none') continue;
      expect(arm.env, id).toMatchObject({
        ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
        MCP_CONNECTION_NONBLOCKING: '0',
      });
    }
  });
});

describe('MCP pin', () => {
  const json = (args: string[]) =>
    JSON.stringify({ mcpServers: { monomind: { command: 'npx', args } } });

  it('reads the version init pinned in .mcp.json', () => {
    expect(mcpPin(json(['-y', '--package=@monoes/monomindcli@2.29.6', 'monomind']))).toBe('2.29.6');
    expect(mcpPin(json(['-y', 'monomind@latest', 'mcp', 'start']))).toBe('latest');
    expect(mcpPin('{"mcpServers":{}}')).toBeNull();
  });

  it('refuses a floating, missing or pre-#853 pin', () => {
    expect(checkMcpPin('2.29.6')).toBeNull();
    expect(checkMcpPin('2.30.0')).toBeNull();
    expect(checkMcpPin('3.0.0')).toBeNull();
    for (const bad of ['2.29.5', '2.9.9', 'latest', null])
      expect(checkMcpPin(bad), String(bad)).toMatch(/2\.29\.6/);
  });
});

/** A newline-delimited JSON-RPC server: `mode` picks how its monograph_query behaves. */
function fakeServer(mode: 'ok' | 'broken' | 'silent') {
  const dir = mkdtempSync(join(tmpdir(), 'mm-ab-fake-mcp-'));
  const file = join(dir, 'server.mjs');
  writeFileSync(
    file,
    `import { createInterface } from 'node:readline';
const mode = ${JSON.stringify(mode)};
createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (mode === 'silent' || m.id === undefined) return;
  const result =
    m.method === 'initialize' ? { serverInfo: { name: 'fake' } }
    : m.method === 'tools/list' ? { tools: [{ name: 'monograph_query' }] }
    : { content: [{ type: 'text', text: mode === 'ok'
        ? 'found ' + m.params.arguments.query + ' env=' + process.env.FAKE_ENV
        : "better-sqlite3's native binary was never built" }] };
  process.stdout.write('log line, not json\\n');
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});
`,
  );
  return {
    command: process.execPath,
    args: [file],
    cwd: dir,
    env: { ...process.env, FAKE_ENV: 'e' },
  };
}

describe('probeMcpServer', () => {
  const query = { name: 'monograph_query', arguments: { query: 'abProbe' }, expect: 'abProbe' };

  it('initializes, lists tools and makes a successful call with the server env', async () => {
    const r = await probeMcpServer({ ...fakeServer('ok'), call: query, timeoutMs: 20_000 });
    expect(r).toMatchObject({ ok: true, tools: 1 });
    expect(r.callText).toContain('found abProbe env=e');
    expect(r.initMs).toBeGreaterThanOrEqual(0);
  });

  it('fails when the tool answers without the expected symbol (the npm 12 sqlite bug)', async () => {
    const r = await probeMcpServer({ ...fakeServer('broken'), call: query, timeoutMs: 20_000 });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('never built');
  });

  it('fails, without hanging, when the server never answers or cannot start', async () => {
    const silent = await probeMcpServer({ ...fakeServer('silent'), timeoutMs: 500 });
    expect(silent).toMatchObject({ ok: false });
    expect(silent.error).toMatch(/timed out/i);
    const missing = await probeMcpServer({ command: '/no/such/bin', args: [], timeoutMs: 5000 });
    expect(missing.ok).toBe(false);
  });
});

describe('graph tool use in the report', () => {
  const ev = (o: object) => JSON.stringify({ v: 1, ...o });
  const call = (id: string, name: string, ok: boolean, output: string) => [
    ev({ type: 'tool_activity', phase: 'start', id, name, kind: 'mcp' }),
    ev({ type: 'tool_activity', phase: 'end', id, name, ok, output }),
  ];

  it('records each monomind call with whether it worked, ToolSearch calls and the reported cost', () => {
    const p = parseExecOutput(
      [
        ...call('1', 'ToolSearch', true, ''),
        ...call('2', 'mcp__monomind__monograph_query', true, 'slugify src/a.mjs:2'),
        ...call(
          '3',
          'mcp__monomind__monograph_context',
          true,
          'Monograph index not built yet. Run monograph_build first.',
        ),
        ...call('4', 'mcp__monomind__monograph_impact', false, 'boom'),
        ev({ type: 'tool_activity', phase: 'start', id: '5', name: 'mcp__monomind__pick' }),
        ev({ type: 'usage', cost_usd: 0.25 }),
        ev({ type: 'usage', cost_usd: null }),
        ev({ type: 'usage', cost_usd: 0.5 }),
      ].join('\n'),
    );
    expect(p.toolSearchCalls).toBe(1);
    expect(p.monomindCalls).toMatchObject([
      { name: 'monograph_query', ok: true },
      { name: 'monograph_context', ok: false },
      { name: 'monograph_impact', ok: false },
      { name: 'pick', ok: null },
    ]);
    expect(p.monomindCalls[0].output).toContain('slugify');
    expect(p.usageCostUsd).toBeCloseTo(0.75);
    expect(parseExecOutput('').usageCostUsd).toBeNull();
  });

  it('summarizes connection and graph tool use per arm', () => {
    const run = (status: string, calls: { ok: boolean | null }[], toolSearchCalls: number) => ({
      arm: 'full',
      status: 'done',
      success: true,
      wallMs: 1,
      mcpServers: [{ name: 'monomind', status }],
      monomindCalls: calls,
      toolSearchCalls,
    });
    const s = summarizeRuns([
      run('connected', [{ ok: true }, { ok: false }], 1),
      run('pending', [], 0),
    ]);
    expect(s.full.graph).toEqual({
      mcpConnected: 1,
      runsWithMonomindCall: 1,
      monomindCalls: 2,
      monomindOk: 1,
      toolSearchCalls: 1,
    });
  });
});
