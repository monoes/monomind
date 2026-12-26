/**
 * `~/.monomind/node-path` names the program the operator's safety hooks run:
 * no role may write it, whether or not it exists and wherever MONOMIND_HOME is.
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fileToolDenied, HOME_DENY_WRITE } from '../../src/orgrt/file-roots.js';
import {
  ensureOperatorProtectedPaths,
  isOperatorProtected,
  operatorProtectedPaths,
} from '../../src/orgrt/operator-protected-paths.js';
import { realPath } from '../../src/orgrt/policy-paths.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'node-record-role-')));
const scratch = (p: string) => mkdtempSync(join(root, p));

describe('the node record and org roles', () => {
  it('is denied to the file tools', () => {
    const home = scratch('home-');
    expect(HOME_DENY_WRITE).toContain('.monomind/node-path');
    expect(fileToolDenied(home, {})).toContain(join(home, '.monomind', 'node-path'));
  });

  it.each([
    ['unset', () => ({})],
    ['set', () => ({ MONOMIND_HOME: scratch('mm-') })],
  ])('is protected before it exists, MONOMIND_HOME %s', (_, env) => {
    const home = scratch('home-');
    const record = join(home, '.monomind', 'node-path');
    const ctx = { home, env: env(), cwd: scratch('proj-') };
    expect(isOperatorProtected(record, ctx, realPath)).toBeDefined();
    expect(operatorProtectedPaths(ctx)).toContain(record);
  });

  it('is stubbed empty on Linux, where a missing path cannot be denied', () => {
    const home = scratch('home-');
    ensureOperatorProtectedPaths({ home, env: {}, platform: 'linux' });
    const record = join(home, '.monomind', 'node-path');
    expect(existsSync(record)).toBe(true);
    expect(readFileSync(record, 'utf-8')).toBe('');
  });
});
