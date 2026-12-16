/**
 * What a default `monomind init` adds to a Claude Code session, per source
 * (`monomind context report`). A budget here is the measured size plus a little
 * room. Raise one only for a change that is worth its tokens in every session.
 *
 * Reads the BUILT code (dist/), like init-listing-budget.test.ts.
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileGeneratedSkills } from '../../scripts/sync-claude-trees.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PKG = join(REPO_ROOT, 'packages/@monomind/cli');
const load = (m: string) => import(pathToFileURL(join(PKG, 'dist/src', m)).href);

/** Tokens (bytes / 4). Measured on 16af39b5b: 985, 2524, 3996, 4, 0, 0. */
const BUDGET = {
  instructions: 1100,
  listings: 2700,
  mcpSchemas: 4200,
  hookText: 150,
  memory: 0,
  perPrompt: 50,
};

let root: string;

beforeAll(() => {
  compileGeneratedSkills(REPO_ROOT);
  root = mkdtempSync(join(tmpdir(), 'mm-context-budget-'));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('the default install context budget', () => {
  it('keeps every source a Claude Code session is charged within budget', async () => {
    const { executeInit } = await load('init/executor.js');
    const { DEFAULT_INIT_OPTIONS } = await load('init/types.js');
    const { buildContextReport } = await load('context/report.js');
    const target = join(root, 'project');
    mkdirSync(target);
    const result = await executeInit({
      ...structuredClone(DEFAULT_INIT_OPTIONS),
      targetDir: target,
      sourceBaseDir: PKG,
      // What `monomind init` passes on a machine with only Claude Code.
      selectedPlatforms: ['claude'],
    });
    expect(result.errors).toEqual([]);

    const [host] = (
      await buildContextReport({
        projectDir: target,
        hosts: ['claude'],
        user: false,
        runHooks: process.platform !== 'win32',
      })
    ).hosts;

    for (const source of ['instructions', 'listings', 'mcpSchemas'] as const) {
      expect(host.sources[source].tokens, `${source} is measured`).toBeGreaterThan(0);
    }
    expect(host.sources.hookText.note).toBeUndefined();
    for (const source of [
      'instructions',
      'listings',
      'mcpSchemas',
      'hookText',
      'memory',
    ] as const) {
      expect(host.sources[source].tokens, source).toBeLessThanOrEqual(BUDGET[source]);
    }
    expect(host.perPromptTokens).toBeLessThanOrEqual(BUDGET.perPrompt);
  }, 120_000);
});
