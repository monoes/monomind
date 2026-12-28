import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InitOptions } from '../init/types.js';

// never created: init itself is mocked
const WIZARD_DIR = join(tmpdir(), 'wizard-test');

const execFileSyncMock = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error('wizard must not shell out to npx');
  }),
);
const runEmbeddingsStepMock = vi.hoisted(() =>
  vi.fn(async () => ({ configured: true, modelReady: true, rerankerReady: true })),
);
const guidanceSetupActionMock = vi.hoisted(() =>
  vi.fn(async () => ({ success: true, data: { changes: [] } })),
);

const executedOptions = vi.hoisted(() => [] as InitOptions[]);
const confirmMessages = vi.hoisted(() => [] as string[]);
const eventLog = vi.hoisted(() => [] as string[]);

const answers = vi.hoisted(() => ({
  select: [] as string[],
  multiSelect: [] as string[][],
  confirm: [] as boolean[],
}));
const multiSelectCalls = vi.hoisted(
  () => [] as { message: string; options: { value: string; selected?: boolean }[] }[],
);

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: execFileSyncMock,
}));

vi.mock('../init/embeddings-step.js', () => ({
  runEmbeddingsStep: runEmbeddingsStepMock,
}));

vi.mock('../commands/guidance.js', () => ({
  guidanceCommand: {
    name: 'guidance',
    description: 'guidance',
    subcommands: [
      {
        name: 'setup',
        description: 'setup',
        action: guidanceSetupActionMock,
      },
    ],
  },
}));

vi.mock('../prompt.js', () => ({
  select: vi.fn(async () => answers.select.shift()),
  multiSelect: vi.fn(async (opts: (typeof multiSelectCalls)[number]) => {
    multiSelectCalls.push(opts);
    return answers.multiSelect.shift();
  }),
  input: vi.fn(async () => '5'),
  confirm: vi.fn(async (opts: { message: string }) => {
    confirmMessages.push(opts.message);
    eventLog.push(`confirm:${opts.message}`);
    return answers.confirm.shift() ?? false;
  }),
}));

vi.mock('../init/detect-platforms.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../init/detect-platforms.js')>()),
  detectInstalledPlatforms: () => [{ id: 'claude', via: ['claude on PATH'] }],
}));

vi.mock('../init/executor.js', () => ({
  executeInit: vi.fn(async (options: InitOptions) => {
    executedOptions.push(options);
    return {
      success: true,
      errors: [],
      warnings: [],
      summary: { skillsCount: 1, commandsCount: 1, agentsCount: 1, hooksEnabled: 4 },
    };
  }),
}));

vi.mock('../init/init-memory.js', () => ({
  reportProjectMemory: vi.fn(),
}));

await import('../commands/init.js');
const { wizardCommand } = await import('../commands/init-wizard.js');
const { output } = await import('../output.js');
output.setVerbosity('quiet');

beforeEach(() => {
  execFileSyncMock.mockClear();
  runEmbeddingsStepMock.mockClear();
  guidanceSetupActionMock.mockClear();
  multiSelectCalls.length = 0;
  executedOptions.length = 0;
  confirmMessages.length = 0;
  eventLog.length = 0;
});

describe('init wizard in-process setup and hook options', () => {
  it('runs embeddings and guidance setup in-process without spawning npx', async () => {
    answers.select = ['default', 'mesh', 'memory', 'Xenova/all-MiniLM-L6-v2'];
    answers.multiSelect = [['claude'], []];
    // enableNeural, enableEmbeddings, enableGates, ingestDocs
    answers.confirm = [false, true, true, false];

    const res = await wizardCommand.action!({
      args: [],
      flags: { _: [] },
      cwd: WIZARD_DIR,
      interactive: true,
    });

    expect(res?.success).toBe(true);
    expect(execFileSyncMock).not.toHaveBeenCalled();
    expect(runEmbeddingsStepMock).toHaveBeenCalledWith('Xenova/all-MiniLM-L6-v2');
    expect(guidanceSetupActionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: WIZARD_DIR,
        flags: expect.objectContaining({ 'project-dir': WIZARD_DIR }),
      }),
    );
  });

  it('does not offer the unused permissionRequest hook option in Custom preset', async () => {
    answers.select = ['custom', 'mesh', 'memory'];
    answers.multiSelect = [
      ['claude'],
      ['settings'],
      ['preToolUse', 'postToolUse', 'userPromptSubmit', 'sessionStart'],
    ];
    // enableNeural, enableEmbeddings, enableGates, ingestDocs
    answers.confirm = [false, false, false, false];

    await wizardCommand.action!({
      args: [],
      flags: { _: [] },
      cwd: WIZARD_DIR,
      interactive: true,
    });

    const hooksPrompt = multiSelectCalls.find((c) => c.message.includes('Select hooks to enable'));
    expect(hooksPrompt).toBeDefined();
    expect(hooksPrompt?.options.map((o) => o.value)).not.toContain('permissionRequest');
  });

  it('forwards --pin <version> into options.mcp.pin like init --pin', async () => {
    answers.select = ['default', 'mesh', 'memory'];
    answers.multiSelect = [['claude'], []];
    answers.confirm = [false, false, false, false];

    await wizardCommand.action!({
      args: [],
      flags: { pin: '2.30.0', _: [] },
      cwd: WIZARD_DIR,
      interactive: true,
    });

    expect(executedOptions).toHaveLength(1);
    expect(executedOptions[0].mcp.pin).toBe('2.30.0');
    expect(executedOptions[0].mcp.userPin).toBe(true);
  });

  it('notes model download and size before asking about embeddings', async () => {
    const spy = vi.spyOn(output, 'writeln').mockImplementation((text?: string) => {
      if (text) eventLog.push(`out:${text}`);
    });
    try {
      answers.select = ['default', 'mesh', 'memory'];
      answers.multiSelect = [['claude'], []];
      answers.confirm = [false, false, false, false];

      await wizardCommand.action!({
        args: [],
        flags: { _: [] },
        cwd: WIZARD_DIR,
        interactive: true,
      });

      const confirmIdx = eventLog.findIndex(
        (e) => e.startsWith('confirm:') && e.includes('ONNX embedding'),
      );
      const noticeIdx = eventLog.findIndex(
        (e) => e.startsWith('out:') && e.toLowerCase().includes('download') && e.includes('MB'),
      );
      expect(confirmIdx).toBeGreaterThan(-1);
      expect(noticeIdx).toBeGreaterThan(-1);
      expect(noticeIdx).toBeLessThan(confirmIdx);
    } finally {
      spy.mockRestore();
    }
  });
});
