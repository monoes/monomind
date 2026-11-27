/**
 * utils/outcomes-log.cjs — route-outcomes.jsonl under contention (#864): a
 * writer that cannot get the lock must neither lose its change nor have it
 * overwritten by the holder's rewrite.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
// The same object the helper requires, so a wrapped method is what it calls.
const cjsFs = require('node:fs');
const pc = require(path.resolve(__dirname, '../../.claude/helpers/handlers/pick-core.cjs'));

const pick = {
  agent: null,
  skill: null,
  method: 'none',
  provider: null,
  confidence: null,
  candidates: [],
};
const route = (sessionId) =>
  pc.persistRoute(tmp, { pick, prompt: `${sessionId} task`, sessionId, shown: false });
/** Any locked write applies what other writers parked. */
const nextLockedWrite = () => pc.joinOutcome(tmp, 'no-such-route', { quality: 1 });

let tmp;
let file;
const records = () =>
  fs
    .readFileSync(file, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outcomes-log-'));
  fs.mkdirSync(path.join(tmp, '.monomind'), { recursive: true });
  file = path.join(tmp, '.monomind', 'route-outcomes.jsonl');
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('route-outcomes.jsonl under a stalled lock holder', () => {
  it('keeps a route recorded while the holder is between its size check and rename', () => {
    const first = route('sess-A');
    const realRename = cjsFs.renameSync;
    let second = null;
    cjsFs.renameSync = (from, to) => {
      // The holder (this join) stalls here for longer than the other writer
      // waits for the lock.
      if (to === file && !second) second = route('sess-B');
      return realRename(from, to);
    };
    try {
      expect(pc.joinOutcome(tmp, first, { agentActuallyUsed: 'coder' })).toBe(true);
    } finally {
      cjsFs.renameSync = realRename;
    }
    expect(second).not.toBeNull();
    nextLockedWrite();
    expect(records().map((r) => r.routeId)).toEqual([first, second]);
    expect(records()[0].agentActuallyUsed).toBe('coder');
  }, 30_000);

  it('applies a route and its join that could not get the lock at the next locked write', () => {
    const first = route('sess-A');
    const lock = `${file}.lock`;
    fs.writeFileSync(lock, String(process.ppid)); // held by another live process
    const second = route('sess-B');
    expect(pc.joinOutcome(tmp, second, { agentActuallyUsed: 'coder' })).toBe(false);
    // Only the holder writes the log.
    expect(records().map((r) => r.routeId)).toEqual([first]);
    fs.rmSync(lock);
    nextLockedWrite();
    nextLockedWrite(); // applied once, not on every later write
    expect(records().map((r) => r.routeId)).toEqual([first, second]);
    expect(records()[1].agentActuallyUsed).toBe('coder');
  }, 30_000);
});
