/**
 * #868: a background rebuild must not run a @monoes/monograph that predates
 * setup-dir routing: it would write .monomind/monograph.db into a project
 * whose state lives in --setup-dir.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const helper = path.resolve(__dirname, '../../.claude/helpers/utils/monograph-resolve.cjs');

const made: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-setup-'));
  made.push(d);
  return fs.realpathSync(d);
}
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  delete process.env.MONOMIND_SETUP_DIR;
  delete process.env.MONOMIND_SETUP_PROJECT;
});

function fakeMonograph(root: string, routed: boolean) {
  const dist = path.join(root, 'pkg', 'dist', 'src');
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.js'), 'export async function buildAsync(){return {};}\n');
  if (routed) fs.writeFileSync(path.join(dist, 'setup-dir.js'), 'export {};\n');
  return {
    entry: path.join(dist, 'index.js'),
    pkgDir: path.join(root, 'pkg'),
    version: '0',
    source: 'global',
  };
}

describe('startRebuild with --setup-dir', () => {
  it('refuses a monograph without setup-dir routing', () => {
    const root = tmp();
    const project = path.join(root, 'project');
    fs.mkdirSync(project);
    process.env.MONOMIND_SETUP_DIR = path.join(root, 'setup');
    process.env.MONOMIND_SETUP_PROJECT = project;
    const { startRebuild } = require(helper);
    const r = startRebuild(project, { resolved: fakeMonograph(root, false) });
    expect(r.mode).toBe('none');
  });

  it('still rebuilds with a routing-aware monograph', () => {
    const root = tmp();
    const project = path.join(root, 'project');
    fs.mkdirSync(project);
    process.env.MONOMIND_SETUP_DIR = path.join(root, 'setup');
    process.env.MONOMIND_SETUP_PROJECT = project;
    const { startRebuild } = require(helper);
    const r = startRebuild(project, { resolved: fakeMonograph(root, true) });
    expect(r.mode).toBe('module');
  });
});
