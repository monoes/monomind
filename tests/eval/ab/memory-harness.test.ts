// Failing-first unit & offline integration tests for #900 memory seeding and
// per-workspace dashboard start/pair/warm/stop. Zero LLM calls, $0 spent.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs helper without type declarations
import { createIsolatedHome } from './env.mjs';
// @ts-expect-error plain .mjs helper without type declarations
import {
  needsDashboard,
  readSecondBrainTelemetry,
  seedTaskMemory,
  startWorkspaceDashboard,
} from './memory.mjs';

const AB = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(AB, '..', '..', '..');
const CLI = join(ROOT, 'packages/@monomind/cli/bin/cli.js');
const HOOK = join(ROOT, 'packages/@monomind/cli/.claude/helpers/handlers/route-handler.cjs');

const tempDirs: string[] = [];
const mkTmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
};

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('arms-memory.json', () => {
  it('defines mem-off, mem-on, core, claudemd, and plain arms with shipped gate defaults on mem-on', () => {
    const arms = JSON.parse(readFileSync(join(AB, 'arms-memory.json'), 'utf8')).arms;
    expect(Object.keys(arms)).toEqual(['plain', 'mem-off', 'mem-on', 'core', 'claudemd']);
    expect(arms['mem-off'].env.MONOMIND_SECOND_BRAIN).toBe('off');
    // mem-on must use the real gate settings the product ships (no fused-gate or floor override).
    expect(arms['mem-on'].env.MONOMIND_SECOND_BRAIN_FUSED_GATE).toBeUndefined();
    expect(arms['mem-on'].env.MONOMIND_SECOND_BRAIN).toBeUndefined();
    expect(arms['mem-on'].secondBrainConfig).toBeUndefined();
    expect(arms['mem-off'].memoryMode).toBe('documents');
    expect(arms['mem-on'].memoryMode).toBe('documents');
    expect(arms.core.memoryMode).toBe('core');
    expect(arms.claudemd.memoryMode).toBe('claudemd');
    expect(arms.plain.memoryMode).toBe('none');
    for (const [id, arm] of Object.entries(arms) as [
      string,
      { settings: string; env?: Record<string, string> },
    ][]) {
      expect(arm.settings, id).toBe('project');
      expect(arm.env, id).toMatchObject({
        ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      });
    }
  });
});

describe('needsDashboard & seedTaskMemory (#900 items 2 & 3)', () => {
  const sampleTask = {
    id: 'mem-sample',
    memory: {
      documents: [
        {
          path: 'policies/retry-policy.md',
          content:
            '# Retry Backoff Policy\n\nAll HTTP retries in this organization use jittered base delay 375ms and header X-Retry-Epoch.\n',
        },
      ],
      core: '- HTTP retries use base delay 375ms and header X-Retry-Epoch.\n',
      claudemd: '## Retry Policy\n- HTTP retries use base delay 375ms and header X-Retry-Epoch.\n',
    },
  };

  it('requires a dashboard only for documents mode, never for core.md or claudemd', () => {
    expect(needsDashboard({ memoryMode: 'documents' }, sampleTask)).toBe(true);
    expect(needsDashboard({ memoryMode: 'core' }, sampleTask)).toBe(false);
    expect(needsDashboard({ memoryMode: 'claudemd' }, sampleTask)).toBe(false);
    expect(needsDashboard({ memoryMode: 'none' }, sampleTask)).toBe(false);
    expect(needsDashboard({ memoryMode: 'documents' }, { id: 'no-mem' })).toBe(false);
  });

  it('seeds core.md within the 2048-byte cap and CLAUDE.md for the control arm', () => {
    const wsCore = mkTmp('mm-ab-seed-core-');
    const rCore = seedTaskMemory(
      wsCore,
      sampleTask,
      { memoryMode: 'core' },
      { cli: CLI, env: process.env },
    );
    expect(rCore.mode).toBe('core');
    expect(readFileSync(join(wsCore, '.monomind', 'memory', 'core.md'), 'utf8')).toContain(
      'X-Retry-Epoch',
    );
    expect(existsSync(join(wsCore, 'CLAUDE.md'))).toBe(false);

    const wsClaude = mkTmp('mm-ab-seed-claudemd-');
    const rClaude = seedTaskMemory(
      wsClaude,
      sampleTask,
      { memoryMode: 'claudemd' },
      { cli: CLI, env: process.env },
    );
    expect(rClaude.mode).toBe('claudemd');
    expect(readFileSync(join(wsClaude, 'CLAUDE.md'), 'utf8')).toContain('X-Retry-Epoch');
    expect(existsSync(join(wsClaude, '.monomind'))).toBe(false);
  });

  it('ingests documents from an external seed dir, pairs and warms a dashboard, delivers via the hook, and stops cleanly', async () => {
    const base = mkTmp('mm-ab-dash-');
    const iso = createIsolatedHome(base, process.env);
    const env = { ...iso.env, MONOMIND_NO_LOCAL_EMBEDDINGS: '1', MONOMIND_RERANKER: '0' };
    const ws = join(base, 'ws');
    mkdirSync(join(ws, '.monomind'), { recursive: true });

    const seeded = seedTaskMemory(ws, sampleTask, { memoryMode: 'documents' }, { cli: CLI, env });
    // Seed files must NOT be placed inside the workspace where grep could find them.
    expect(existsSync(join(ws, 'policies', 'retry-policy.md'))).toBe(false);
    expect(seeded.seedDir && existsSync(seeded.seedDir)).toBe(true);

    const dash = await startWorkspaceDashboard(ws, {
      root: ROOT,
      env,
      warmQuery: 'retry backoff policy delay header X-Retry-Epoch',
    });
    try {
      expect(dash.port).toBeGreaterThan(0);
      expect(existsSync(join(ws, '.monomind', 'control.json'))).toBe(true);
      expect(existsSync(join(ws, '.monomind', 'dashboard-token'))).toBe(true);
      expect(dash.warmMethod).toMatch(/keyword|semantic/);

      // Exercise the real prompt hook in a child process against the paired workspace dashboard.
      // Without embeddings, default mem-on injects nothing; MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK=1
      // restores keyword delivery for offline harness wiring verification.
      const memArms = JSON.parse(readFileSync(join(AB, 'arms-memory.json'), 'utf8')).arms;
      const runHook = (
        prompt: string,
        sessionId: string,
        armName: 'mem-on' | 'mem-off',
        extraEnv: Record<string, string> = {},
      ) => {
        const script = `
          const hook = require(${JSON.stringify(HOOK)});
          hook.handle({
            prompt: ${JSON.stringify(prompt)},
            hookInput: { session_id: ${JSON.stringify(sessionId)} },
            CWD: ${JSON.stringify(ws)},
            isSimpleCommand: () => false,
            _buildKnowledgeSearchFn: () => async () => null,
            runWithTimeout: async (fn) => fn(),
          }).catch((e) => { console.error(e); process.exit(1); });
        `;
        const childEnv: Record<string, string> = {
          ...env,
          ...memArms[armName].env,
          MONOMIND_HOOK_QUIET: '1',
          ...extraEnv,
        };
        const p = spawnSync(process.execPath, ['-e', script], {
          cwd: ws,
          env: childEnv,
          encoding: 'utf8',
        });
        expect(p.status, p.stderr).toBe(0);
        return p.stdout;
      };

      const defaultNoEmbOut = runHook(
        'HTTP retries retry backoff policy delay header',
        'ab-dash-0',
        'mem-on',
      );
      expect(defaultNoEmbOut).not.toContain('X-Retry-Epoch');
      expect(defaultNoEmbOut).toContain('monomind download-embeddings');

      const onOut = runHook(
        'HTTP retries retry backoff policy delay header',
        'ab-dash-1',
        'mem-on',
        { MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK: '1' },
      );
      expect(onOut).toContain('X-Retry-Epoch');
      const offOut = runHook(
        'HTTP retries retry backoff policy delay header',
        'ab-dash-2',
        'mem-off',
        { MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK: '1' },
      );
      expect(offOut).not.toContain('X-Retry-Epoch');

      const sb = readSecondBrainTelemetry(ws);
      expect(sb).toMatchObject({
        prompts: 3,
        injectedCount: 1,
        heldCount: 1,
        arms: { on: 2, off: 1 },
      });
      expect(sb.events[0].skip_reason).toBe('no-embedding-model');
      expect(sb.events[1].corpus).toBe('second-brain');
      expect(sb.events[1].tokens).toBeGreaterThan(0);
      expect(sb.heldTokens).toBeGreaterThan(0);
    } finally {
      await dash.stop();
      seeded.cleanup();
    }

    // Dashboard must be stopped after cleanup.
    let alive = true;
    try {
      process.kill(dash.pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  }, 60_000);

  it('suppresses keyword-mode distractor injection by default and restores it with MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK=1', async () => {
    const memArms = JSON.parse(readFileSync(join(AB, 'arms-memory.json'), 'utf8')).arms;
    const sampleDistractors = [
      'mem-d01-query-string-encode.json',
      'mem-d02-parse-link-header.json',
      'mem-d03-coupon-clamp.json',
    ].map((f) => JSON.parse(readFileSync(join(AB, 'tasks-memory', f), 'utf8')));

    let injectedDefault = 0;
    let injectedOptIn = 0;
    for (const task of sampleDistractors) {
      const base = mkTmp(`mm-ab-dist-${task.id}-`);
      const iso = createIsolatedHome(base, process.env);
      const env = { ...iso.env, MONOMIND_NO_LOCAL_EMBEDDINGS: '1', MONOMIND_RERANKER: '0' };
      const ws = join(base, 'ws');
      mkdirSync(join(ws, '.monomind'), { recursive: true });
      const seeded = seedTaskMemory(ws, task, memArms['mem-on'], { cli: CLI, env });
      const dash = await startWorkspaceDashboard(ws, {
        root: ROOT,
        env,
        warmQuery: task.prompt.slice(0, 200),
      });
      try {
        const run = (sessionId: string, extraEnv: Record<string, string> = {}) => {
          const script = `
            const hook = require(${JSON.stringify(HOOK)});
            hook.handle({
              prompt: ${JSON.stringify(task.prompt)},
              hookInput: { session_id: ${JSON.stringify(sessionId)} },
              CWD: ${JSON.stringify(ws)},
              isSimpleCommand: () => false,
              _buildKnowledgeSearchFn: () => async () => null,
              runWithTimeout: async (fn) => fn(),
            }).catch((e) => { console.error(e); process.exit(1); });
          `;
          const p = spawnSync(process.execPath, ['-e', script], {
            cwd: ws,
            env: { ...env, ...memArms['mem-on'].env, MONOMIND_HOOK_QUIET: '1', ...extraEnv },
            encoding: 'utf8',
          });
          expect(p.status, p.stderr).toBe(0);
        };
        run(`dist-default-${task.id}`);
        const sbDefault = readSecondBrainTelemetry(ws);
        if (sbDefault && sbDefault.injectedCount > 0) injectedDefault += 1;

        run(`dist-optin-${task.id}`, { MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK: '1' });
        const sbOptIn = readSecondBrainTelemetry(ws);
        if (sbOptIn && sbOptIn.injectedCount > 0) injectedOptIn += 1;
      } finally {
        await dash.stop();
        seeded.cleanup();
      }
    }
    expect(injectedDefault).toBe(0);
    expect(injectedOptIn).toBe(sampleDistractors.length);
  }, 90_000);
});
