/** The trial scripts run on Linux and macOS, whose `date` and `stat` differ: `date -Is` is a
 *  GNU abbreviation, and `stat -c` is GNU only (BSD stat takes `-f`). */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '../..');
const ABBREVIATED = /\bdate(?:\s+-[a-zA-Z]+)*\s+-I(?!(?:date|hours|minutes|seconds)?(?!\w))/;
const GNU_STAT = /\bstat\s+(?:-[a-zA-Z]*c\b|--(?:format|printf)\b)/;
const IDLE_END = join(ROOT, 'tests/eval/org/trials/idle-end.sh');

/** `file:line` of every tracked shell script line matching `pattern`. */
function linesMatching(pattern: RegExp): string[] {
  const scripts = execFileSync('git', ['ls-files', '-z', '*.sh'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  expect(scripts).toContain('tests/eval/org/trials/idle-end.sh');
  return scripts.flatMap((file) =>
    readFileSync(join(ROOT, file), 'utf8')
      .split('\n')
      .flatMap((line, i) => (pattern.test(line) ? [`${file}:${i + 1}`] : [])),
  );
}

describe('shell scripts', () => {
  it('spell out the date -I format', () => {
    expect(linesMatching(ABBREVIATED)).toEqual([]);
  });

  it('use no GNU-only stat format', () => {
    expect(linesMatching(GNU_STAT)).toEqual([]);
  });
});

const base = mkdtempSync(join(tmpdir(), 'idle-end-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

// reason: idle-end.sh is a bash script, run by the eval trials on Linux and macOS only.
describe.skipIf(process.platform === 'win32')('idle-end.sh', () => {
  it("ends a trial whose bus has been quiet, from the bus file's age", () => {
    const run = join(base, '.monomind', 'orgs', 'trial', 'run-1');
    const bin = join(base, 'bin');
    mkdirSync(run, { recursive: true });
    mkdirSync(bin);
    writeFileSync(join(run, 'bus.jsonl'), '{}\n');
    const quietSince = Date.now() / 1000 - 700;
    utimesSync(join(run, 'bus.jsonl'), quietSince, quietSince);
    // The script polls every 30 s; the test does not wait.
    writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, 'sleep'), 0o755);
    const cli = join(base, 'cli.js');
    writeFileSync(cli, "require('fs').writeFileSync('cli-args', process.argv.slice(2).join(' '));");

    execFileSync('bash', [IDLE_END, base, 'trial', cli], {
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
      timeout: 20_000,
    });

    const ended = JSON.parse(readFileSync(join(base, 'idle-ended.json'), 'utf8'));
    expect(ended.idleSeconds).toBeGreaterThanOrEqual(700);
    expect(ended.idleSeconds).toBeLessThan(800);
    expect(readFileSync(join(base, 'cli-args'), 'utf8')).toBe('org stop trial');
  }, 30_000);
});
