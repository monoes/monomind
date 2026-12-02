import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertNoTmpLeak,
  checkTmpLitter,
  formatTmpLitter,
  leakedEntries,
  tmpLitter,
} from './tmp-leak-guard.js';

const made: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'mm-leak-guard-'));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('tmp leak guard', () => {
  it('passes for an empty or missing dir and for a few entries', () => {
    const dir = scratch();
    expect(() => assertNoTmpLeak(dir)).not.toThrow();
    expect(() => assertNoTmpLeak(join(dir, 'missing'))).not.toThrow();
    for (let i = 0; i < 5; i++) mkdirSync(join(dir, `d${i}`));
    expect(() => assertNoTmpLeak(dir)).not.toThrow();
  });

  it('fails and names the leaked entries past the limit', () => {
    const dir = scratch();
    for (let i = 0; i < 6; i++) writeFileSync(join(dir, `leak-${i}`), '');
    expect(leakedEntries(dir)).toHaveLength(6);
    expect(() => assertNoTmpLeak(dir)).toThrow(/leaked 6 entries.*leak-0/);
    expect(() => assertNoTmpLeak(dir, 6)).not.toThrow();
  });
});

describe('tool-owned entries', () => {
  it('are not counted', () => {
    const dir = scratch();
    for (const n of ['node-compile-cache', 'claude-1000', 'srt-mux-1-0.sock'])
      mkdirSync(join(dir, n));
    expect(leakedEntries(dir)).toEqual([]);
  });
});

describe('tmp litter report', () => {
  it('groups leftover entries by the text before the first dash', () => {
    const dir = scratch();
    for (let i = 0; i < 4; i++) mkdirSync(join(dir, `mm-a-${i}`));
    for (let i = 0; i < 2; i++) writeFileSync(join(dir, `vitest-${i}`), '');
    writeFileSync(join(dir, 'plain'), '');
    writeFileSync(join(dir, 'node-compile-cache'), '');
    expect(tmpLitter(dir)).toEqual({
      total: 7,
      byPrefix: [
        ['mm', 4],
        ['vitest', 2],
        ['plain', 1],
      ],
    });
  });

  it('shows the top 5 prefixes in one line, nothing for an empty dir', () => {
    const dir = scratch();
    expect(formatTmpLitter(tmpLitter(dir))).toBe('');
    for (let p = 0; p < 7; p++)
      for (let i = 0; i <= p; i++) writeFileSync(join(dir, `p${p}-${i}`), '');
    const line = formatTmpLitter(tmpLitter(dir));
    expect(line).toMatch(/28 entries/);
    expect(line).toMatch(/p6 7, p5 6, p4 5, p3 4, p2 3/);
    expect(line).not.toMatch(/p1 /);
    expect(line.split('\n')).toHaveLength(1);
  });

  it('is off by default, prints in report mode, fails only in strict mode past the limit', () => {
    const dir = scratch();
    for (let i = 0; i < 3; i++) writeFileSync(join(dir, `x-${i}`), '');
    const saved = process.env.MONOMIND_TEST_TMP_GUARD;
    const write = process.stderr.write;
    const out: string[] = [];
    process.stderr.write = ((s: string) => out.push(s) > 0) as typeof process.stderr.write;
    try {
      delete process.env.MONOMIND_TEST_TMP_GUARD;
      expect(() => checkTmpLitter(dir, 2)).not.toThrow();
      expect(out).toEqual([]);
      process.env.MONOMIND_TEST_TMP_GUARD = 'report';
      expect(() => checkTmpLitter(dir, 2)).not.toThrow();
      expect(out).toEqual(["[tmp litter] tests left 3 entries in the run's TMPDIR: x 3\n"]);
      process.env.MONOMIND_TEST_TMP_GUARD = 'strict';
      expect(() => checkTmpLitter(dir, 3)).not.toThrow();
      expect(() => checkTmpLitter(dir, 2)).toThrow(/left 3 entries/);
    } finally {
      process.stderr.write = write;
      if (saved === undefined) delete process.env.MONOMIND_TEST_TMP_GUARD;
      else process.env.MONOMIND_TEST_TMP_GUARD = saved;
    }
    expect(leakedEntries(dir)).toHaveLength(3);
  });
});

describe('the test run keeps TMPDIR in its own temp root', () => {
  it('points os.tmpdir() at a run temp dir, outside the throwaway home', () => {
    expect(basename(tmpdir())).toMatch(/^(t|f)-/);
    expect(tmpdir().startsWith(process.env.HOME as string)).toBe(false);
  });
});
