// #950: `monomind agent models` CLI --include-superseded flag & filtered-model note.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelsResult } from '../orgrt/agent-models.js';
import type { CommandContext } from '../types.js';

const listRuntimeModelsMock =
  vi.fn<(runtime: string, opts?: { includeSuperseded?: boolean }) => Promise<ModelsResult>>();
const recordCatalogMock = vi.fn();

vi.mock('../orgrt/agent-models.js', () => ({
  listRuntimeModels: (...args: [string, { includeSuperseded?: boolean }?]) =>
    listRuntimeModelsMock(...args),
  runtimeBinaryVersion: async () => undefined,
}));

vi.mock('../latest-models.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../latest-models.js')>();
  return {
    ...actual,
    recordCatalog: (...args: unknown[]) => recordCatalogMock(...args),
  };
});

const { modelsCommand } = await import('../commands/agent-models.js');

function makeCtx(flags: Record<string, unknown> = {}): CommandContext {
  return {
    args: [],
    flags: { _: [], runtime: 'codex', ...flags },
    cwd: process.cwd(),
    interactive: false,
  };
}

describe('monomind agent models command (#950)', () => {
  afterEach(() => {
    listRuntimeModelsMock.mockReset();
    recordCatalogMock.mockReset();
    vi.restoreAllMocks();
  });

  it('declares --include-superseded boolean option', () => {
    const opt = modelsCommand.options?.find((o) => o.name === 'include-superseded');
    expect(opt).toBeDefined();
    expect(opt?.type).toBe('boolean');
  });

  it('passes includeSuperseded flag through to listRuntimeModels', async () => {
    listRuntimeModelsMock.mockResolvedValue({
      v: 1,
      runtime: 'codex',
      supported: true,
      models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' }],
    });
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await modelsCommand.action?.(makeCtx({ 'include-superseded': true }));
    expect(listRuntimeModelsMock).toHaveBeenCalledWith('codex', { includeSuperseded: true });

    listRuntimeModelsMock.mockClear();
    await modelsCommand.action?.(makeCtx());
    expect(listRuntimeModelsMock).toHaveBeenCalledWith('codex', { includeSuperseded: false });

    writeSpy.mockRestore();
  });

  it('prints a concise note in human-readable output when models are blocked and superseded', async () => {
    listRuntimeModelsMock.mockResolvedValue({
      v: 1,
      runtime: 'codex',
      supported: true,
      models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' }],
      filtered: [
        { id: 'gpt-6-astra', label: 'GPT-6-Astra', reason: 'blocked' },
        {
          id: 'gpt-6.1-sol',
          label: 'GPT-6.1-Sol',
          reason: 'superseded',
          replaced_by: 'gpt-6.2-sol',
        },
      ],
    });
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    const res = await modelsCommand.action?.(makeCtx());
    expect(res?.success).toBe(true);
    const out = writeSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(out).toContain('2 models hidden');
    expect(out).toMatch(/1 blocked/i);
    expect(out).toMatch(/1 superseded/i);
    expect(out).toContain('--include-superseded');
  });

  it('omits the --include-superseded hint when only blocked models are hidden', async () => {
    listRuntimeModelsMock.mockResolvedValue({
      v: 1,
      runtime: 'codex',
      supported: true,
      models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' }],
      filtered: [{ id: 'gpt-6-astra', label: 'GPT-6-Astra', reason: 'blocked' }],
    });
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await modelsCommand.action?.(makeCtx());
    const out = writeSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(out).toContain('1 model hidden');
    expect(out).toMatch(/1 blocked/i);
    expect(out).not.toContain('--include-superseded');
  });

  it('prints no hidden note when filtered is absent', async () => {
    listRuntimeModelsMock.mockResolvedValue({
      v: 1,
      runtime: 'codex',
      supported: true,
      models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' }],
    });
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await modelsCommand.action?.(makeCtx());
    const out = writeSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(out).not.toMatch(/hidden/i);
  });

  it('emits filtered inside JSON output without printing the human-readable note', async () => {
    const payload: ModelsResult = {
      v: 1,
      runtime: 'codex',
      supported: true,
      models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' }],
      filtered: [
        {
          id: 'gpt-6.1-sol',
          label: 'GPT-6.1-Sol',
          reason: 'superseded',
          replaced_by: 'gpt-6.2-sol',
        },
      ],
    };
    listRuntimeModelsMock.mockResolvedValue(payload);
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await modelsCommand.action?.(makeCtx({ json: true }));
    const out = writeSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(JSON.parse(out)).toEqual(payload);
  });
});
