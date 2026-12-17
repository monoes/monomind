// #884: what the route, tool, API impact and god node tools answer, and which
// documents the build's pre-scan counts.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { walkDocs } from '../commands/monograph-shared.js';
import type { MCPTool } from '../mcp-tools/types.js';

let root: string;
let tools: MCPTool[];

const write = (file: string, lines: string[]): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), `${lines.join('\n')}\n`);
};

async function ask(name: string, input: Record<string, unknown> = {}): Promise<string> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`tool not registered: ${name}`);
  const result = (await tool.handler(input, undefined)) as { content: { text: string }[] };
  return result.content.map((c) => c.text).join('\n');
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mg-route-answers-'));
  write('src/server.ts', [
    'declare const app: any;',
    'declare const server: any;',
    'export function health() { return report(); }',
    'export function report() { return 1; }',
    "app.get('/health', health);", // line 5
    "app.get('/inline', async () => 1);", // line 6
    "server.tool('ping', {}, health);", // line 7
    "app.post('/fwd', async (req: any, res: any) => { await report(req, res); });", // line 8
    "server.tool('works', {}, async (args: any) => { return args.n + 1; });", // line 9
  ]);
  write('tests/server.test.ts', [
    'declare const app: any;',
    'declare const server: any;',
    "app.get('/fake', fake);",
    "server.tool('fake_tool', {}, fake);",
  ]);
  write('README.md', ['# Readme']);
  write('scratch/notes.md', ['# Ignored']);
  write('.gitignore', ['.monomind/', 'scratch/']);
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  vi.stubEnv('MONOMIND_CWD', root);
  const { buildAsync } = await import('@monoes/monograph');
  await buildAsync(root, { onProgress: () => {} });
  tools = (await import('../mcp-tools/monograph/index.js')).allMonographTools;
}, 120_000);

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('monograph_route_map', () => {
  it('shows where each route is declared and who handles it', async () => {
    const text = await ask('monograph_route_map');
    expect(text).toContain('GET /health  src/server.ts:5 → health  (src/server.ts:3)');
    expect(text).toMatch(
      /GET \/inline {2}src\/server\.ts:6 → inline function, lines 6-6 {2}\[its calls are not traced to it\]$/m,
    );
    expect(text).toContain(
      'POST /fwd  src/server.ts:8 → report  (src/server.ts:4)  [inline handler that only forwards its arguments to it]',
    );
    expect(text).toContain('Routes (3 total): Handlers: 2 linked, 1 inline');
    expect(text).not.toContain('/fake');
    expect(text).toContain('1 in test files not listed: includeTests=true');
  });

  it('lists test routes when asked', async () => {
    const text = await ask('monograph_route_map', { includeTests: true });
    expect(text).toContain('GET /fake  tests/server.test.ts:3');
  });

  it('says so when only test files declare a matching route', async () => {
    const text = await ask('monograph_route_map', { prefix: '/fake' });
    expect(text).toContain('No routes found');
    expect(text).toContain('1 in test files not listed: includeTests=true');
  });
});

describe('monograph_tool_map', () => {
  it('shows declaration and handler, without test tools', async () => {
    const text = await ask('monograph_tool_map');
    expect(text).toContain('ping  src/server.ts:7 → health  (src/server.ts:3)');
    expect(text).toContain(
      'Tools (2): Handlers: 1 linked, 1 inline (calls inside them not traced)',
    );
    expect(text).not.toContain('fake_tool');
    expect(text).toContain(
      'works  src/server.ts:9 → inline function, lines 9-9  [its calls are not traced to it]',
    );
    expect(await ask('monograph_tool_map', { includeTests: true })).toContain('fake_tool');
  });
});

describe('monograph_api_impact', () => {
  it('names the declaration and the handler', async () => {
    const text = await ask('monograph_api_impact', { routePath: '/health' });
    expect(text).toContain('Declared: src/server.ts:5');
    expect(text).toContain('Handler: health  src/server.ts:3');
  });

  it('gives no risk rating when it cannot name the handler', async () => {
    const text = await ask('monograph_api_impact', { routePath: '/inline' });
    expect(text).toContain('risk=unknown');
    expect(text).toContain('Declared: src/server.ts:6');
    expect(text).toContain('Handler: inline function, lines 6-6 of src/server.ts');
    expect(text).toContain('callees are not listed');
  });

  it('names the function an inline handler forwards to, and says so', async () => {
    const text = await ask('monograph_api_impact', { routePath: '/fwd' });
    expect(text).toContain('Handler: report  src/server.ts:4  [inline handler that only forwards');
  });
});

describe('monograph_god_nodes', () => {
  it('does not rank processes', async () => {
    const text = await ask('monograph_god_nodes');
    expect(text).toContain('health');
    expect(text).not.toContain('[Process]');
    expect(text).not.toContain('[Tool]');
  });
});

describe('build pre-scan', () => {
  it('counts only documents the indexer would read', async () => {
    const docs = await walkDocs(root, []);
    expect(docs.map((d) => d.path)).toEqual([join(root, 'README.md')]);
  });
});
