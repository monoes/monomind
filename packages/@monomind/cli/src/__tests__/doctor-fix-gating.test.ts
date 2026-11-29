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
