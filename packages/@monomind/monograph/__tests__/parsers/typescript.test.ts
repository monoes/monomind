import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFile } from '../../src/parsers/loader.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(__dirname, '../fixtures/sample.ts');

describe('TypeScript parser', () => {
  let result: Awaited<ReturnType<typeof parseFile>>;

  beforeAll(async () => {
    const source = readFileSync(fixturePath, 'utf-8');
    result = await parseFile(fixturePath, source, 'src/sample.ts');
  });

  it('extracts the interface node', () => {
    expect(result.nodes.some(n => n.label === 'Interface' && n.name === 'UserService')).toBe(true);
  });

  it('extracts the class node', () => {
    expect(result.nodes.some(n => n.label === 'Class' && n.name === 'UserServiceImpl')).toBe(true);
  });

  it('extracts the function node', () => {
    expect(result.nodes.some(n => n.label === 'Function' && n.name === 'helperFn')).toBe(true);
  });

  it('extracts the method node', () => {
    expect(result.nodes.some(n => n.label === 'Method' && n.name === 'getUser')).toBe(true);
  });

  it('records the implements clause for resolution', () => {
    expect(result.module?.types).toContainEqual(
      expect.objectContaining({ name: 'UserService', heritage: 'IMPLEMENTS' }),
    );
  });

  it('extracts the IMPORTS edge for fs/promises', () => {
    expect(result.edges.some(e => e.relation === 'IMPORTS' && e.targetId.includes('fs'))).toBe(true);
  });

  it('marks exported symbols', () => {
    const cls = result.nodes.find(n => n.name === 'UserServiceImpl');
    expect(cls?.isExported).toBe(true);
  });

  it('parses JSX in a TSX file without recovered parse errors', async () => {
    const tsx = 'export function App() { return <main><h1>Hello</h1></main>; }';
    const tsxResult = await parseFile('/tmp/App.tsx', tsx, 'src/App.tsx');

    expect(tsxResult.parseErrors).toEqual([]);
    expect(tsxResult.nodes.some(n => n.label === 'Function' && n.name === 'App')).toBe(true);
  });
});
