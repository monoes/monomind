// #884: route and tool maps say where each declaration is, resolve the handler
// they can name (never a guess), and leave test files out by default.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { getMonographApiImpact } from '../../../src/mcp-tools/api-impact.js';
import { getMonographRouteMap } from '../../../src/mcp-tools/route-map.js';
import { getToolMap } from '../../../src/mcp-tools/tool-map.js';
import { buildAsync } from '../../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../../src/storage/db.js';

let repo: string;
let db: ReturnType<typeof openDb>;

const write = (file: string, lines: string[]): void => {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), `${lines.join('\n')}\n`);
};

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'mg-route-tool-'));
  write('src/handlers.ts', [
    'export function listUsers(req: any, res: any) { res.json([]); }',
    'export const userController = {',
    '  removeUser(req: any, res: any) { res.end(); },',
    '};',
  ]);
  write('src/server.ts', [
    "import { listUsers, userController } from './handlers.js';",
    'declare const app: any;',
    'function auth(req: any, res: any, next: any) { next(); }',
    'function health(req: any, res: any) { res.end(); }',
    "app.get('/health', health);", // line 5
    "app.get('/users', auth, listUsers);", // line 6
    "app.delete('/users/:id', auth, userController.removeUser);", // line 7
    "app.post('/inline', auth, async (req: any, res: any) => {", // line 8
    '  res.end();',
    '});',
  ]);
  write('src/tools.ts', [
    'declare const server: any;',
    'function runGreet(args: any) { return args; }',
    "server.tool('greet', { name: { type: 'string' } }, runGreet);", // line 3
    'export const searchTool = {', // line 4
    "  name: 'search',",
    '  async handler(args: any) { return args; },',
    '};',
    'export const inlineTool = {',
    "  name: 'inline_only',", // line 9
    '  handler: async (args: any) => args,',
    '};',
    'export const namedTool = {',
    "  name: 'named',", // line 13
    '  handler: runGreet,',
    '};',
    'export function get(key: string) { return key; }',
    'export const configTool = {',
    "  name: 'config_get',", // line 18
    '  handler: async (args: any) => args,',
    '};',
  ]);
  write('tests/server.test.ts', [
    'declare const app: any;',
    'declare const server: any;',
    'function fake() {}',
    "app.get('/fake', fake);",
    "server.tool('fake_tool', {}, fake);",
  ]);
  await buildAsync(repo, { onProgress: () => {} });
  db = openDb(join(repo, '.monomind', 'monograph.db'));
}, 120_000);

afterAll(() => {
  closeDb(db);
  rmSync(repo, { recursive: true, force: true });
});

describe('route map', () => {
  const routes = () =>
    getMonographRouteMap(db, {}).routes.map((r) => [
      `${r.method} ${r.path}`,
      r.line,
      r.handlerName,
      r.handlerFile,
    ]);

  it('gives every route its declaration line and the handler it can name', () => {
    expect(routes()).toEqual([
      ['GET /health', 5, 'health', 'src/server.ts'],
      ['GET /users', 6, 'listUsers', 'src/handlers.ts'],
      ['DELETE /users/:id', 7, 'removeUser', 'src/handlers.ts'],
      ['POST /inline', 8, null, null],
    ]);
    expect(getMonographRouteMap(db, {}).routes[0]!.filePath).toBe('src/server.ts');
  });

  it('leaves test files out unless asked, and counts them', () => {
    expect(getMonographRouteMap(db, {}).excludedTests).toBe(1);
    const all = getMonographRouteMap(db, { includeTests: true });
    expect(all.total).toBe(5);
    expect(all.excludedTests).toBe(0);
  });
});

describe('api impact', () => {
  it('finds the handler of an imported route handler', () => {
    const result = getMonographApiImpact(db, { routePath: '/users', method: 'GET' });
    expect(result.route).toMatchObject({ filePath: 'src/server.ts', line: 6 });
    expect(result.handler?.name).toBe('listUsers');
  });

  it('says where an unresolved route is declared', () => {
    const result = getMonographApiImpact(db, { routePath: '/inline' });
    expect(result.handler).toBeNull();
    expect(result.route).toMatchObject({ filePath: 'src/server.ts', line: 8 });
  });

  it('does not answer with a test route unless asked', () => {
    expect(getMonographApiImpact(db, { routePath: '/fake' }).route).toBeNull();
    expect(
      getMonographApiImpact(db, { routePath: '/fake', includeTests: true }).route,
    ).not.toBeNull();
  });
});

describe('tool map', () => {
  it('gives every tool its line and only handlers the source names', () => {
    expect(getToolMap(db).map((t) => [t.name, t.line, t.handlerName])).toEqual([
      ['config_get', 18, null],
      ['greet', 3, 'runGreet'],
      ['inline_only', 9, null],
      ['named', 13, 'runGreet'],
      ['search', 5, 'handler'],
    ]);
  });

  it('leaves test files out unless asked', () => {
    expect(getToolMap(db).map((t) => t.name)).not.toContain('fake_tool');
    expect(getToolMap(db, { includeTests: true }).map((t) => t.name)).toContain('fake_tool');
  });
});
