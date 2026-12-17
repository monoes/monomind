/**
 * A second `init` over a folder that is already set up: it does not call
 * what it wrote last time "created", and its doctor pass skips the machine
 * checks that no init write can change. A first run and `--force` are
 * unchanged.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeInit } from '../init/executor.js';
import { isAlreadySetUp } from '../init/fast-path.js';
import { DEFAULT_INIT_OPTIONS } from '../init/types.js';

let dir: string;
const options = (extra: Record<string, unknown> = {}) => ({
  ...DEFAULT_INIT_OPTIONS,
  targetDir: dir,
  deferDoctor: true,
  initMemory: false,
  noRegister: true,
  ...extra,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mm-init-fast-'));
  writeFileSync(join(dir, 'README.md'), '# Demo\n\nSome words about the demo project.\n');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('re-running init', () => {
  it('does not report the registry or knowledge dir as created when they existed', async () => {
    const first = await executeInit(options());
    expect(first.created.files).toContain('.monomind/registry.json');
    await new Promise((r) => setTimeout(r, 5)); // the registry stamps its build time
    const second = await executeInit(options());
    expect(second.created.files).not.toContain('.monomind/registry.json');
    expect(second.created.files).not.toContain('.monomind/knowledge/');
  }, 120000);
});

describe('isAlreadySetUp', () => {
  it('is false on a first run, true after one, false under --force', async () => {
    expect(isAlreadySetUp(dir, options())).toBe(false);
    await executeInit(options());
    expect(isAlreadySetUp(dir, options())).toBe(true);
    expect(isAlreadySetUp(dir, options({ force: true }))).toBe(false);
  }, 120000);
});

describe('doctor skipMachineChecks', () => {
  it('leaves out the machine checks and keeps the project ones', async () => {
    const { doctorCommand } = await import('../commands/doctor.js');
    const ids = async (flags: Record<string, unknown>) => {
      const res = (await doctorCommand.action!({
        args: [],
        flags: { _: [], problemsOnly: true, offline: true, ...flags },
        cwd: dir,
        interactive: false,
      } as never)) as { data: { results: { component: string }[] } };
      return new Set(res.data.results.map((r) => r.component));
    };
    const all = await ids({});
    const fast = await ids({ skipMachineChecks: true });
    expect(all.has('node')).toBe(true);
    expect(fast.has('node')).toBe(false);
    expect(fast.has('helpers')).toBe(true);
    expect(fast.has('gitignore')).toBe(true);
  }, 120000);
});

describe('copy stamps', () => {
  it('still restores a shipped file the user deleted and keeps one they edited', async () => {
    const { readdirSync, readFileSync, rmSync: rm } = await import('node:fs');
    await executeInit(options());
    await executeInit(options());
    const skills = join(dir, '.claude', 'skills');
    const name = readdirSync(skills).sort()[0];
    const file = join(skills, name, 'SKILL.md');
    const shipped = readFileSync(file, 'utf8');
    rm(file);
    await executeInit(options());
    expect(readFileSync(file, 'utf8')).toBe(shipped);
    writeFileSync(file, `${shipped}\nmy own note\n`);
    const kept = await executeInit(options());
    expect(readFileSync(file, 'utf8')).toContain('my own note');
    expect(kept.kept ?? []).toContain(`.claude/skills/${name}/SKILL.md`);
    const again = await executeInit(options());
    expect(again.kept ?? []).toContain(`.claude/skills/${name}/SKILL.md`);
  }, 180000);
});
