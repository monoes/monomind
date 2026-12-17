/**
 * npm 12 refuses `allow-scripts` in a project-scoped install (EALLOWSCRIPTS).
 * Run under npx, npm exports the user's ~/.npmrc `allow-scripts` into the
 * environment as `npm_config_allow_scripts`, so the nested `npm ci` that
 * installs an optional dependency failed. The install runs with
 * --ignore-scripts, so the setting has nothing to allow there: it is dropped
 * from npm's environment, and every other npm setting is kept.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ensureOptionalDependency } from '../utils/optional-deps.js';
import { FAKE_PINS, fakeNpm, HOST, notFound, SDK } from './fixtures/optional-deps-fixture.js';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mm-deps-npm12-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

it('runs the install without the allow-scripts setting npx exports, keeping the rest', async () => {
  const npm = fakeNpm('installed');
  let seen: NodeJS.ProcessEnv = {};
  const env: NodeJS.ProcessEnv = {
    MONOMIND_HOME: home,
    npm_config_allow_scripts: 'better-sqlite3',
    NPM_CONFIG_ALLOW_SCRIPTS: 'better-sqlite3',
    npm_config_registry: 'https://registry.example.test/',
  };
  await ensureOptionalDependency(SDK, {
    env,
    resolveOwn: notFound,
    log: () => {},
    host: HOST,
    pins: FAKE_PINS,
    runNpm: async (args, cwd, e) => {
      seen = e;
      await npm.run(args, cwd, e);
    },
  });
  expect(Object.keys(seen).filter((k) => /^npm_config_allow_scripts$/i.test(k))).toEqual([]);
  expect(seen.npm_config_registry).toBe('https://registry.example.test/');
  expect(env.npm_config_allow_scripts).toBe('better-sqlite3');
});
