/**
 * Runs the real prompt hook against the real warm search endpoint.
 */

import * as fs from 'node:fs';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import * as bridge from '../../memory/memory-bridge.js';
import { handleOrgKnowledgeRoutes } from '../../ui/routes-org-knowledge.mjs';
import { handleRoutesPages } from '../../ui/server-routes-pages.mjs';
import type { GateStore } from './store.js';

const HOOK = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../../.claude/helpers/handlers/route-handler.cjs',
);

interface Hook {
  handle(ctx: Record<string, unknown>): Promise<void>;
  secondBrain: { timeoutMs: number; deadlineMs: number; excerptChars: number };
}

export const hookModule = (): Hook => createRequire(import.meta.url)(HOOK) as Hook;

/** The dashboard token of the project `withHook` pairs with the endpoint. */
const GATE_TOKEN = 'gate';

export async function startEndpoint(): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    // The hook has the server prove itself first, as the real dashboard does.
    if (req.url?.startsWith('/api/identity')) {
      void handleRoutesPages(req, res, '/api/identity', null, {
        dashboardAuthValue: GATE_TOKEN,
        tokenState: { path: null },
      });
      return;
    }
    void handleOrgKnowledgeRoutes(req, res, req.url, null, {
      _getKnowledgeBridge: async () => bridge,
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/**
 * Pairs the project with a live endpoint and passes `run` a function that
 * submits one prompt to the hook and returns what it printed.
 */
export async function withHook<T>(
  store: GateStore,
  run: (prompt: (text: string, session: string) => Promise<string>) => Promise<T>,
): Promise<T> {
  const endpoint = await startEndpoint();
  const quiet = process.env.MONOMIND_HOOK_QUIET;
  const log = console.log;
  try {
    const dir = path.join(store.root, '.monomind');
    fs.writeFileSync(
      path.join(dir, 'control.json'),
      JSON.stringify({ url: endpoint.url, pid: process.pid }),
    );
    fs.writeFileSync(path.join(dir, 'dashboard-token'), GATE_TOKEN);
    process.env.MONOMIND_HOOK_QUIET = '1';
    const hook = hookModule();
    return await run(async (prompt, session) => {
      const lines: string[] = [];
      console.log = (...args: unknown[]) => {
        lines.push(args.join(' '));
      };
      try {
        await hook.handle({
          prompt,
          hookInput: { session_id: session },
          CWD: store.root,
          isSimpleCommand: () => false,
          _buildKnowledgeSearchFn: () => async () => null,
          runWithTimeout: async (search: () => Promise<unknown>) => search(),
        });
      } finally {
        console.log = log;
      }
      return lines.join('\n');
    });
  } finally {
    console.log = log;
    if (quiet === undefined) delete process.env.MONOMIND_HOOK_QUIET;
    else process.env.MONOMIND_HOOK_QUIET = quiet;
    endpoint.close();
  }
}

/** The `[SECOND BRAIN]` excerpt texts for `prompt`, without source and section labels. */
export async function injectedExcerpts(store: GateStore, prompt: string): Promise<string[]> {
  // The score floor is calibrated for the real model; this gate checks the text.
  fs.writeFileSync(path.join(store.root, '.monomind', 'second-brain.json'), '{"relevanceFloor":0}');
  return withHook(store, async (submit) => {
    let output = '';
    // The hook waits for the server a bounded time; a loaded machine gets more attempts.
    for (
      let attempt = 0;
      attempt < 20 && !output.includes('Second Brain document store');
      attempt++
    )
      output = await submit(prompt, `gate-${attempt}`);
    expect(output, 'the hook did not answer from the document store').toContain(
      'from the Second Brain document store',
    );
    return output
      .split('\n')
      .filter((line) => line.startsWith('  • ['))
      .map((line) => line.replace(/^ {2}• \[[^\]]*\] (section: .*? — )?/, ''));
  });
}
