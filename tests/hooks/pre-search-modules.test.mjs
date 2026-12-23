/**
 * The Grep hook runs before every search, so it loads only what opens the
 * graph database, not the whole of @monoes/monograph (about 260 modules).
 * Needs the built package, like the hook it runs.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HANDLER = path.join(ROOT, '.claude/helpers/hook-handler.cjs');
const MONOGRAPH = path.join(ROOT, 'packages/@monomind/monograph');
const MAX_MODULES = 40;

let tmp;

const git = (...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd: tmp,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();

beforeEach(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pre-search-mods-')));
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'c0');
  const { openDb, closeDb } = await import(
    pathToFileURL(path.join(MONOGRAPH, 'dist/src/storage/db.js')).href
  );
  const db = openDb(path.join(tmp, '.monomind', 'monograph.db'));
  db.prepare("INSERT INTO index_meta VALUES ('last_commit_hash', ?)").run(git('rev-parse', 'HEAD'));
  db.prepare(
    "INSERT INTO nodes (id, name, label, file_path, start_line, norm_label) VALUES ('1', 'computeWidgetScore', 'Function', 'src/widget.ts', 42, 'computewidgetscore')",
  ).run();
  closeDb(db);
  fs.mkdirSync(path.join(tmp, 'node_modules', '@monoes'), { recursive: true });
  fs.symlinkSync(MONOGRAPH, path.join(tmp, 'node_modules', '@monoes', 'monograph'), 'junction');
  fs.writeFileSync(
    path.join(tmp, 'count.cjs'),
    "let n = 0;\nrequire('node:module').registerHooks({ load(url, ctx, next) { if (!url.startsWith('node:')) n++; return next(url, ctx); } });\nprocess.on('exit', () => require('node:fs').writeFileSync(process.env.MODULE_COUNT, String(n)));\n",
  );
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('the pre-search hook', () => {
  it(`hints from the graph while loading at most ${MAX_MODULES} modules`, () => {
    const count = path.join(tmp, 'count.txt');
    const env = { ...process.env, CLAUDE_PROJECT_DIR: tmp, MODULE_COUNT: count };
    delete env.MONOMIND_HOOK_QUIET;
    delete env.MONOMIND_SDK_AGENT;
    const r = spawnSync(
      process.execPath,
      ['--require', path.join(tmp, 'count.cjs'), HANDLER, 'pre-search'],
      {
        cwd: tmp,
        env,
        input: JSON.stringify({ tool_name: 'Grep', tool_input: { pattern: 'computeWidgetScore' } }),
        encoding: 'utf-8',
        timeout: 20000,
      },
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('computeWidgetScore found at src/widget.ts:42');
    expect(Number(fs.readFileSync(count, 'utf-8'))).toBeLessThanOrEqual(MAX_MODULES);
  });
});
