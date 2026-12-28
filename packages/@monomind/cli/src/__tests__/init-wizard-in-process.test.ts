import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InitOptions } from '../init/types.js';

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
  confirm: vi.fn(async () => answers.confirm.shift() ?? false),
}));

vi.mock('../init/detect-platforms.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../init/detect-platforms.js')>()),
  detectInstalledPlatforms: () => [{ id: 'claude', via: ['claude on PATH'] }],
}));

vi.mock('../init/executor.js', () => ({
  executeInit: vi.fn(async (_options: InitOptions) => ({
    success: true,
    errors: [],
    warnings: [],
    summary: { skillsCount: 1, commandsCount: 1, agentsCount: 1, hooksEnabled: 4 },
  })),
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
      cwd: '/tmp/wizard-test',
      interactive: true,
    });

    expect(res?.success).toBe(true);
    expect(execFileSyncMock).not.toHaveBeenCalled();
    expect(runEmbeddingsStepMock).toHaveBeenCalledWith('Xenova/all-MiniLM-L6-v2');
    expect(guidanceSetupActionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/tmp/wizard-test',
        flags: expect.objectContaining({ 'project-dir': '/tmp/wizard-test' }),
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
      cwd: '/tmp/wizard-test',
      interactive: true,
    });

    const hooksPrompt = multiSelectCalls.find((c) => c.message.includes('Select hooks to enable'));
    expect(hooksPrompt).toBeDefined();
    expect(hooksPrompt?.options.map((o) => o.value)).not.toContain('permissionRequest');
  });
});
