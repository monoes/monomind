/**
 * `monomind --help` (and every other plain CLI run) must not load the MCP
 * server, the memory initializer or the intelligence store. bin/cli.js used
 * to import dist/src/index.js, whose public-API re-exports (index-exports.ts)
 * pull all three in, with node:http and ~45 memory modules behind them. It
 * now imports dist/src/cli-app.js.
 *
 * Spawns the built CLI (like bin-cli-version-fast-path.test.ts) with a
 * resolve hook that logs every module URL it loads.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const scratch = mkdtempSync(join(tmpdir(), 'monomind-light-load-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const loader = join(scratch, 'log-resolve.mjs');
writeFileSync(
  loader,
  [
    "import { appendFileSync } from 'node:fs';",
    "import { registerHooks } from 'node:module';",
    'registerHooks({',
    '  resolve(specifier, context, next) {',
    '    const r = next(specifier, context);',
    '    appendFileSync(process.env.MONOMIND_RESOLVE_LOG, `${r.url}\\n`);',
    '    return r;',
    '  },',
    '});',
  ].join('\n'),
);

function loadedUrls(args: string[]): string[] {
  const log = join(scratch, `${args.join('-').replace(/\W+/g, '_')}.log`);
  const home = join(scratch, 'home');
  const cwd = join(scratch, 'cwd');
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  execFileSync(
    process.execPath,
    ['--import', pathToFileURL(loader).href, join(root, 'bin', 'cli.js'), ...args],
    {
      cwd,
      encoding: 'utf-8',
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        XDG_DATA_HOME: join(home, '.local', 'share'),
        XDG_STATE_HOME: join(home, '.local', 'state'),
        XDG_CACHE_HOME: join(home, '.cache'),
        MONOMIND_AUTO_UPDATE: 'false',
        CI: '1',
        MONOMIND_RESOLVE_LOG: log,
      },
    },
  );
  return readFileSync(log, 'utf-8').split('\n').filter(Boolean);
}

describe('bin/cli.js --help loads no heavy modules', () => {
  it.each(['--help', 'hooks --help'])('%s', (line) => {
    const urls = loadedUrls(line.split(' '));
    const heavy = urls.filter((u) => /\/(mcp-server|memory-initializer|intelligence)\.js$/.test(u));
    expect(heavy).toEqual([]);
    expect(urls.some((u) => u.endsWith('/dist/src/cli-app.js'))).toBe(true);
  });
});
