import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() =>
  vi.fn((...args: unknown[]) => {
    const forwardArgs = args[1] as string[];
    const mode = forwardArgs[1];
    const child = new EventEmitter();
    setImmediate(() => {
      process.stdout.write(`${JSON.stringify({ mode, ok: true })}\n`);
      child.emit('close', 0);
    });
    return child;
  }),
);

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: (...args: unknown[]) => spawnMock(...args),
}));
vi.mock('@monoes/monobrowse', () => ({ findChrome: () => '/usr/bin/chrome' }));
vi.mock('../browser/managed-chrome.js', () => ({ ensureManagedChrome: vi.fn() }));

const { designCommand } = await import('../commands/design-detect.js');
const { output } = await import('../output.js');

function subcommand(name: string) {
  const cmd = designCommand.subcommands?.find((sc) => sc.name === name);
  if (!cmd?.action) throw new Error(`no ${name} subcommand`);
  return cmd;
}

describe('design detect and fix --json stdout purity', () => {
  let chunks: string[];
  let writeSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    chunks = [];
    output.setVerbosity('normal');
    spawnMock.mockClear();
    writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
  });

  afterEach(() => {
    writeSpy.mockRestore();
  });

  it('emits only parseable JSON on stdout for design detect --json', async () => {
    const res = await subcommand('detect').action!({
      args: ['.'],
      flags: { json: true, _: ['.'] },
      cwd: process.cwd(),
      interactive: false,
    });

    expect(res?.success).toBe(true);
    const parsed = JSON.parse(chunks.join(''));
    expect(parsed).toEqual({ mode: 'detect', ok: true });
  });

  it('emits only parseable JSON on stdout for design fix --json', async () => {
    const res = await subcommand('fix').action!({
      args: ['.'],
      flags: { json: true, 'dry-run': true, _: ['.'] },
      cwd: process.cwd(),
      interactive: false,
    });

    expect(res?.success).toBe(true);
    const parsed = JSON.parse(chunks.join(''));
    expect(parsed).toEqual({ mode: 'fix', ok: true });
  });
});
