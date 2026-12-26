/**
 * Ways around the two content exceptions of the planted-path watch, and ways
 * to break its records: aliased and linked paths, hard links, malformed
 * records, look-alike content and concurrent writers. Temp dirs throughout.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';

import { AGENT_CONTEXT_ENV_MARKERS } from '../../src/orgrt/agent-context.js';
import { contentHash } from '../../src/orgrt/plant-content.js';

const scratch = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
let root: string;
let home: string;
let op: string;

beforeEach(() => {
  for (const k of AGENT_CONTEXT_ENV_MARKERS) vi.stubEnv(k, undefined);
  root = scratch('ph-root-');
  home = scratch('ph-home-');
  op = scratch('ph-op-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', undefined);
  vi.stubEnv('MONOMIND_ORGRT_OPERATOR_DIR', op);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const dir = (...parts: string[]): string => {
  const d = join(...parts);
  mkdirSync(d, { recursive: true });
  return d;
};
const put = (path: string, content: string): string => {
  writeFileSync(path, content);
  return path;
};
const link = (target: string, at: string): string => {
  symlinkSync(target, at);
  return at;
};
describe('content that only looks alike', () => {
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');

  it('a file spelling out a directory listing is not that directory', () => {
    const d = dir(root, 'd');
    put(join(d, 'config'), '[core]\n\tfsmonitor = x\n');
    const listing = `dir\0${JSON.stringify([['config', contentHash(join(d, 'config'))]])}`;
    const file = put(join(root, 'f'), listing);
    expect(contentHash(file)).not.toBe(contentHash(d));
    expect(contentHash(file)).not.toBe(sha(listing));
  });

  it('a file spelling out a link is not that link', () => {
    const file = put(join(root, 'f'), 'link\0/tmp/x');
    expect(contentHash(file)).not.toBe(contentHash(link('/tmp/x', join(root, 'l'))));
  });
});
