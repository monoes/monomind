// #884: a handler written in the route or tool declaration has no symbol of its
// own. One that only forwards its parameters to a function is linked to that
// function; any other is recorded as inline, so the tools can say so instead of
// "not resolved". Nothing is linked on a guess.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { getMonographApiImpact } from '../../../src/mcp-tools/api-impact.js';
import { getMonographRouteMap } from '../../../src/mcp-tools/route-map.js';
import { getToolMap } from '../../../src/mcp-tools/tool-map.js';
import { buildAsync } from '../../../src/pipeline/orchestrator.js';
import { parseInlineHandler } from '../../../src/pipeline/phases/handler-resolver.js';
import { closeDb, openDb } from '../../../src/storage/db.js';

let repo: string;
let db: ReturnType<typeof openDb>;

const write = (file: string, lines: string[]): void => {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), `${lines.join('\n')}\n`);
};

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'mg-inline-handlers-'));
  write('src/api.ts', [
    'declare const server: any;',
    'declare function text(x: unknown): unknown;',
    'export function doThing(args: any) { return args; }',
    'export class Api {',
    '  handle(req: any, res: any) { res.end(); }',
    '  setup(app: any) {',
    "    app.post('/rpc', async (req: any, res: any) => {", // line 7
    '      await this.handle(req, res);',
    '    });',
    "    app.get('/health', (_req: any, res: any) => {", // line 10
    '      res.json({ ok: true });',
    '    });',
    "    app.get('/body', (req: any, res: any) => doThing(req.body));", // line 13
    '  }',
    '}',
    "server.tool('fwd', {}, async (args: any) => doThing(args));",
    "server.tool('work', {}, async (args: any) => { return args.x + 1; });", // line 17
    'export const objFwdTool = {',
    "  name: 'obj_fwd',",
    '  handler: async (input: any) => {',
    '    return doThing(input);',
    '  },',
    '};',
    'export const objWorkTool = {',
    "  name: 'obj_work',", // line 25
    '  handler: async (input: any) => {',
    '    const a = 1;',
    '    return a + input;',
    '  },',
    '};',
    'export const wrappedTool = {',
    "  name: 'wrapped',",
    '  handler: async (input: any) => text(await doThing(input)),', // line 33
    '};',
    'declare const app: any;',
    'declare function wrap(f: unknown): any;',
    "app.get('/wrapped', wrap(doThing as any));",
    "export const wrapTool = { name: 'wrap_tool', handler: wrap(doThing as any) };",
  ]);
  await buildAsync(repo, { onProgress: () => {} });
  db = openDb(join(repo, '.monomind', 'monograph.db'));
}, 120_000);

afterAll(() => {
  closeDb(db);
  rmSync(repo, { recursive: true, force: true });
});

describe('inline route handlers', () => {
  const route = (path: string) =>
    getMonographRouteMap(db, { prefix: path }).routes.find((r) => r.path === path)!;

  it('links a handler that only forwards its parameters, saying how it knows', () => {
    const rpc = route('/rpc');
    expect(rpc.handlerName).toBe('handle');
    expect(rpc.handlerNote).toMatch(/only forwards/);
    expect(rpc.inlineHandler).toBeNull();
    const impact = getMonographApiImpact(db, { routePath: '/rpc' });
    expect(impact.handler?.name).toBe('handle');
    expect(impact.handlerNote).toMatch(/only forwards/);
  });

  it('records, but does not link, one that does its own work', () => {
    const health = route('/health');
    expect(health.handlerName).toBeNull();
    expect(health.inlineHandler).toEqual({ startLine: 10, endLine: 12 });
    expect(getMonographApiImpact(db, { routePath: '/health' }).inlineHandler).toEqual({
      startLine: 10,
      endLine: 12,
    });
  });

  it('does not link a call that passes more than the parameters', () => {
    const body = route('/body');
    expect(body.handlerName).toBeNull();
    expect(body.inlineHandler).toEqual({ startLine: 13, endLine: 13 });
  });
});

describe('a handler passed through a wrapper call', () => {
  it('links the route and the tool to the one name the wrapper is given, saying so', () => {
    const wrapped = getMonographRouteMap(db, { prefix: '/wrapped' }).routes[0]!;
    expect(wrapped.handlerName).toBe('doThing');
    expect(wrapped.handlerNote).toMatch(/wrapper call/);
    const tool = getToolMap(db, { tool: 'wrap_tool' })[0]!;
    expect(tool.handlerName).toBe('doThing');
    expect(tool.handlerNote).toMatch(/wrapper call/);
    expect(tool.inlineHandler).toBeNull();
  });
});

describe('inline tool handlers', () => {
  const tool = (name: string) => getToolMap(db, { tool: name }).find((t) => t.name === name)!;

  it.each(['fwd', 'obj_fwd'])('links %s to the function it forwards to', (name) => {
    expect(tool(name).handlerName).toBe('doThing');
    expect(tool(name).handlerNote).toMatch(/only forwards/);
    expect(tool(name).inlineHandler).toBeNull();
  });

  it.each([
    ['work', 17],
    ['obj_work', 26],
    ['wrapped', 33],
  ])('records %s as inline and links nothing', (name, line) => {
    expect(tool(name).handlerName).toBeNull();
    expect(tool(name).inlineHandler?.startLine).toBe(line);
  });
});

describe('parseInlineHandler', () => {
  const parse = (text: string) => parseInlineHandler({ text, start: 0, end: text.length }, text);

  it('is not a function for a name, a call or an object', () => {
    for (const text of ['handler', 'make()', '{ a: 1 }', 'x ? a : b']) {
      expect(parse(text)).toBeNull();
    }
  });

  it('forwards only a body that is one call with the function\'s own parameters', () => {
    expect(parse('(a, b) => run(a, b)')?.delegate).toBe('run');
    expect(parse('async (a) => { return await this.run(a); }')?.delegate).toBe('run');
    expect(parse('function (a) { run(a); }')?.delegate).toBe('run');
    expect(parse('(a) => run(a).then(done)')?.delegate).toBeUndefined();
    expect(parse('(a) => { run(a); other(a); }')?.delegate).toBeUndefined();
    expect(parse('(a) => run(a, 1)')?.delegate).toBeUndefined();
    expect(parse('(a) => run(a.b)')?.delegate).toBeUndefined();
  });
});
