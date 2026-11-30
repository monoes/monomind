/**
 * `init` and its subcommands never install the model runtime
 * (@huggingface/transformers, about 500 MB) on their own: seeding the Second
 * Brain and the doctor pass open the memory store, which used to start the
 * first-use install. The installer is injected here: npm is a spy.
 */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const npm = vi.hoisted(() =>
  vi.fn(async (): Promise<void> => {
    throw new Error('offline');
  }),
);

// The runtime is absent (no own copy, an empty deps dir) and npm is the spy.
vi.mock('../utils/optional-deps.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../utils/optional-deps.js')>();
  const resolveOwn = (name: string): never => {
    throw Object.assign(new Error(`Cannot find package '${name}'`), { code: 'MODULE_NOT_FOUND' });
  };
  const injected = <T extends object>(o?: T) => ({
    ...o,
    resolveOwn,
    runNpm: npm,
    log: () => {},
  });
  return {
    ...real,
    ensureOptionalDependency: (name: never, o?: object) =>
      real.ensureOptionalDependency(name, injected(o)),
    optionalDependencyPresent: (name: never, o?: object) =>
      real.optionalDependencyPresent(name, injected(o)),
    optionalDependencyOwnDir: () => undefined,
  };
});
// Doctor's monoes-tools fix runs real installers; it is not under test.
vi.mock('../commands/doctor-monoes-checks.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fixMonoesTools: async () => null,
}));

import { initCommand } from '../commands/init.js';
import { shutdownBridge } from '../memory/memory-bridge.js';
import { output } from '../output.js';
import {
  loadTransformers,
  resetTransformersLoader,
  withoutRuntimeInstall,
} from '../utils/transformers-loader.js';

const ENV = ['MONOMIND_HOME', 'MONOMIND_CWD', 'MONOMIND_NO_AUTO_INSTALL', 'CI'] as const;
const saved = new Map<string, string | undefined>();
let root: string;

beforeEach(() => {
  // Under the test run's own HOME, which the suite removes afterwards.
  root = realpathSync(mkdtempSync(join(homedir(), 'mm-init-noinstall-')));
  for (const key of ENV) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
  process.env.MONOMIND_HOME = join(root, 'mm-home');
  mkdirSync(join(root, 'mm-home'), { recursive: true });
  npm.mockClear();
  resetTransformersLoader();
});

afterEach(async () => {
  await shutdownBridge();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.restoreAllMocks();
});

describe('setup never installs the model runtime on its own', () => {
  it('init --yes seeds documents and runs doctor without an install, and says what to run', async () => {
    const project = join(root, 'project');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'README.md'), '# Billing\n\nInvoices are sent on the first.\n');
    process.env.MONOMIND_CWD = project;
    const printed: string[] = [];
    const keep = (...args: unknown[]) => void printed.push(args.join(' '));
    vi.spyOn(output, 'writeln').mockImplementation(keep);
    for (const method of ['printInfo', 'printWarning', 'printSuccess', 'printError'] as const)
      vi.spyOn(output, method).mockImplementation(keep);
    vi.spyOn(console, 'log').mockImplementation(keep);

    const res = await initCommand.action?.({
      args: [],
      flags: { _: [], yes: true, watch: false, platforms: 'claude', 'start-all': false },
      cwd: project,
      interactive: false,
    } as never);

    expect(res?.success).toBe(true);
    expect(npm).not.toHaveBeenCalled();
    const text = printed.join('\n');
    expect(text).toMatch(/without vectors/);
    expect(text).toMatch(/embedding runtime \(@huggingface\/transformers, about 500 MB\)/);
    expect(text).toContain('monomind download-embeddings');
    expect(text).toContain('monomind init --with-embeddings');
  }, 180_000);

  it('refuses a first-use install inside setup and names both commands', async () => {
    await expect(withoutRuntimeInstall(() => loadTransformers())).rejects.toThrow(
      /download-embeddings.*init --with-embeddings/s,
    );
    expect(npm).not.toHaveBeenCalled();
  });

  it('still installs when an explicit download asks for it inside setup', async () => {
    await expect(withoutRuntimeInstall(() => loadTransformers({ retry: true }))).rejects.toThrow(
      /Could not install/,
    );
    expect(npm).toHaveBeenCalledTimes(1);
  });

  it('leaves first-use install outside setup as it was', async () => {
    // A refusal inside setup leaves no "failed a moment ago" marker behind.
    await expect(withoutRuntimeInstall(() => loadTransformers())).rejects.toThrow();
    await expect(loadTransformers()).rejects.toThrow(/Could not install/);
    expect(npm).toHaveBeenCalledTimes(1);
  });

  it.each(['skills', 'hooks'])(
    'init %s does not install it either',
    async (name) => {
      const project = join(root, name);
      mkdirSync(project, { recursive: true });
      writeFileSync(join(project, 'README.md'), '# Refunds\n\nRefunds take five days.\n');
      process.env.MONOMIND_CWD = project;
      vi.spyOn(output, 'writeln').mockImplementation(() => {});
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const sub = initCommand.subcommands?.find((c) => c.name === name);

      const res = await sub?.action?.({
        args: [],
        flags: { _: [] },
        cwd: project,
        interactive: false,
      } as never);

      expect(res?.success).toBe(true);
      expect(npm).not.toHaveBeenCalled();
    },
    180_000,
  );
});
