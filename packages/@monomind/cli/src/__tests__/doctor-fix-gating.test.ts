/**
 * `doctor --fix` only fixes `warn`/`fail` results: a `skipped` (or `info`)
 * result never calls its fixer, and `--offline` never runs fixMonoesTools
 * (it shells out to brew/curl/sudo). The fixer is always mocked here.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const monoes = vi.hoisted(() => ({
  check: vi.fn(),
  fix: vi.fn(async (): Promise<boolean | null> => true),
}));

vi.mock('../commands/doctor-monoes-checks.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../commands/doctor-monoes-checks.js')>()),
  checkMonoesTools: monoes.check,
  fixMonoesTools: monoes.fix,
}));

const project = vi.hoisted(() => {
  const warn = (name: string) => async () => ({ name, status: 'warn' as const, message: 'x' });
  return {
    checkMemoryKnowledgeGraph: vi.fn(warn('Memory Knowledge Graph')),
    fixPostTaskGraphEntries: vi.fn(async () => true),
    checkGitignoreCoverage: vi.fn(warn('Gitignore Coverage')),
    fixGitignoreCoverage: vi.fn(async () => true),
    checkAppleDoubleSidecars: vi.fn(warn('AppleDouble Sidecars')),
    fixAppleDoubleSidecars: vi.fn(() => 1),
    checkHelpersFresh: vi.fn(warn('Helper Files')),
    fixStaleHelpers: vi.fn(async () => true),
  };
});
const claude = vi.hoisted(() => ({
  checkClaudeCode: vi.fn(async () => ({
    name: 'Claude Code CLI',
    status: 'warn' as const,
    message: 'x',
  })),
  installClaudeCode: vi.fn(async () => true),
}));

vi.mock('../commands/doctor-project-checks.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../commands/doctor-project-checks.js')>()),
  ...project,
}));
vi.mock('../commands/doctor-env-checks.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../commands/doctor-env-checks.js')>()),
  ...claude,
}));

import { doctorCommand } from '../commands/doctor.js';
import type { CommandContext, CommandResult } from '../types.js';

const run = (flags: Record<string, unknown>) =>
  doctorCommand.action?.({
    args: [],
    flags: { _: [], component: 'monoes-tools', fix: true, ...flags },
    cwd: process.cwd(),
    interactive: false,
  } as CommandContext) as Promise<CommandResult>;

const fixes = (r: CommandResult) =>
  (r.data as { fixes: { component: string; outcome: string }[] }).fixes;

describe('doctor --fix gating', () => {
  afterEach(() => {
    monoes.check.mockReset();
    monoes.fix.mockReset();
  });

  it('--offline never calls fixMonoesTools', async () => {
    monoes.check.mockResolvedValue({ name: 'monoes Tools', status: 'warn', message: 'x' });
    const result = await run({ offline: true });
    expect(monoes.fix).not.toHaveBeenCalled();
    expect(fixes(result)).toEqual([]);
  });

  it.each(['skipped', 'info', 'pass'])('a %s result never calls its fix', async (status) => {
    monoes.check.mockResolvedValue({ name: 'monoes Tools', status, message: 'x' });
    await run({});
    expect(monoes.fix).not.toHaveBeenCalled();
  });

  it('a warn result calls its fix; a no-op fix is not recorded as applied', async () => {
    monoes.check.mockResolvedValue({ name: 'monoes Tools', status: 'warn', message: 'x' });
    monoes.fix.mockResolvedValue(null);
    const result = await run({});
    expect(monoes.fix).toHaveBeenCalledTimes(1);
    expect(fixes(result)).toEqual([]);
  });
});

// `--install` ran the whole fix block, so it removed stored knowledge graph
// entries, deleted files and rewrote the project's .gitignore without --fix.
describe('doctor --install without --fix', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  const destructive = [
    ['kg', project.fixPostTaskGraphEntries],
    ['gitignore', project.fixGitignoreCoverage],
    ['appledouble', project.fixAppleDoubleSidecars],
  ] as const;

  it.each(destructive)('does not apply the %s fix', async (component, fix) => {
    const result = await run({ component, install: true, fix: false });
    expect(fix).not.toHaveBeenCalled();
    expect(fixes(result)).toEqual([]);
  });

  it.each(destructive)('--fix applies the %s fix', async (component, fix) => {
    await run({ component, fix: true });
    expect(fix).toHaveBeenCalledTimes(1);
  });

  it('still installs Claude Code', async () => {
    await run({ component: 'claude', install: true, fix: false });
    expect(claude.installClaudeCode).toHaveBeenCalledTimes(1);
  });

  it('still refreshes helpers, which never replaces a file the user changed', async () => {
    await run({ component: 'helpers', install: true, fix: false });
    expect(project.fixStaleHelpers).toHaveBeenCalledTimes(1);
  });

  it('still fixes the monoes tool installs', async () => {
    monoes.check.mockResolvedValue({ name: 'monoes Tools', status: 'warn', message: 'x' });
    await run({ install: true, fix: false });
    expect(monoes.fix).toHaveBeenCalledTimes(1);
  });
});
