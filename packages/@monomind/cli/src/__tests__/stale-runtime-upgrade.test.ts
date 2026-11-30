/**
 * A release that moves a runtime pin leaves the older download behind. That
 * must be said (doctor, `init upgrade`, search answers), the older copy must
 * not be loaded, and no search may start the new download on its own.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { downgradeFreshInstallWarnings } from '../commands/doctor-fresh-install.js';
import { checkSecondBrainModel } from '../commands/doctor-memory-checks.js';
import { OPTIONAL_DEPENDENCIES } from '../utils/optional-deps.js';
import {
  embeddingUnavailableDetail,
  staleRuntime,
  staleRuntimeNotice,
  staleRuntimes,
} from '../utils/stale-runtimes.js';
import { loadTransformers, resetTransformersLoader } from '../utils/transformers-loader.js';
import { notFound } from './fixtures/optional-deps-fixture.js';

const HF = '@huggingface/transformers';
const SDK = '@anthropic-ai/claude-agent-sdk';
const PINNED = OPTIONAL_DEPENDENCIES[HF].version;

let home: string;
let env: NodeJS.ProcessEnv;
const absent = (extra: Record<string, unknown> = {}) => ({
  env,
  resolveOwn: notFound,
  log: () => {},
  ...extra,
});
const leaveBehind = (dir: string): void => {
  mkdirSync(join(home, 'deps', dir), { recursive: true, mode: 0o700 });
};

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'mm-stale-')));
  env = { MONOMIND_HOME: home };
  mkdirSync(join(home, 'deps'), { recursive: true, mode: 0o700 });
  resetTransformersLoader();
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('detecting a runtime left behind by a moved pin', () => {
  it('names the installed version, the wanted one and the command', () => {
    leaveBehind('@huggingface+transformers@4.3.0');
    const stale = staleRuntime(HF, absent());
    expect(stale).toMatchObject({ name: HF, wanted: PINNED, installed: ['4.3.0'] });
    const notice = staleRuntimeNotice(stale!);
    expect(notice).toContain(`${HF}@${PINNED}`);
    expect(notice).toContain('4.3.0');
    expect(notice).toContain('monomind download-embeddings');
  });

  it('is not stale on a fresh install, or when monomind resolves the pin itself', () => {
    expect(staleRuntime(HF, absent())).toBeUndefined();
    leaveBehind('@huggingface+transformers@4.3.0');
    expect(staleRuntime(HF, { env })).toBeUndefined(); // the checkout's devDependency
  });

  it('lists every stale runtime with its own command', () => {
    leaveBehind('@huggingface+transformers@4.3.0');
    leaveBehind('@anthropic-ai+claude-agent-sdk@0.3.319');
    const all = staleRuntimes(absent());
    expect(all.map((s) => s.name).sort()).toEqual([SDK, HF]);
    expect(staleRuntimeNotice(all.find((s) => s.name === SDK)!)).toContain('monomind deps install');
  });

  it('says why embeddings are unavailable', () => {
    expect(embeddingUnavailableDetail(absent())).toMatch(/is not installed.*download-embeddings/);
    leaveBehind('@huggingface+transformers@4.3.0');
    expect(embeddingUnavailableDetail(absent())).toMatch(/4\.3\.0.*download-embeddings/);
  });
});

describe('the loader after an upgrade', () => {
  it('does not download on its own, and leaves no failed-install marker', async () => {
    leaveBehind('@huggingface+transformers@4.3.0');
    let npmRan = false;
    const ensure = absent({ runNpm: async () => void (npmRan = true) });
    await expect(loadTransformers({ ensure })).rejects.toThrow(
      /4\.3\.0[\s\S]*monomind download-embeddings/,
    );
    expect(npmRan).toBe(false);
    // The explicit request still goes through to the installer.
    await expect(
      loadTransformers({
        retry: true,
        ensure: absent({ runNpm: async () => void (npmRan = true) }),
      }),
    ).rejects.toThrow(/Could not install/);
    expect(npmRan).toBe(true);
  });
});

describe('doctor after an upgrade', () => {
  it('warns with the stale version and the fix, even with nothing indexed', async () => {
    leaveBehind('@huggingface+transformers@4.3.0');
    const check = await checkSecondBrainModel(absent());
    expect(check.status).toBe('warn');
    expect(check.message).toContain('4.3.0');
    expect(check.message).toContain(PINNED);
    expect(check.fix).toContain('monomind download-embeddings');
  });

  it('is not relabelled as expected on a fresh install', async () => {
    leaveBehind('@huggingface+transformers@4.3.0');
    const project = join(home, 'project');
    mkdirSync(join(project, '.monomind'), { recursive: true });
    writeFileSync(join(project, '.monomind', 'x'), '');
    const settled = [{ ...(await checkSecondBrainModel(absent())), component: 'second-brain' }];
    downgradeFreshInstallWarnings(settled, project);
    expect(settled[0].status).toBe('warn');
  });
});
