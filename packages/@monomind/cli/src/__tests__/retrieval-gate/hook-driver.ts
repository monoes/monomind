/**
 * Runs the real prompt hook against the real warm search endpoint, and returns
 * the excerpt lines it would inject.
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
import type { GateStore } from './store.js';

const HOOK = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../../.claude/helpers/handlers/route-handler.cjs',
);

interface Hook {
  handle(ctx: Record<string, unknown>): Promise<void>;
}

async function startEndpoint(): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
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

/** The `[SECOND BRAIN]` excerpt texts for `prompt`, without source and section labels. */
export async function injectedExcerpts(store: GateStore, prompt: string): Promise<string[]> {
  const endpoint = await startEndpoint();
  const quiet = process.env.MONOMIND_HOOK_QUIET;
  const log = console.log;
  try {
    const dir = path.join(store.root, '.monomind');
    fs.writeFileSync(
      path.join(dir, 'control.json'),
      JSON.stringify({ url: endpoint.url, pid: process.pid }),
    );
    fs.writeFileSync(path.join(dir, 'dashboard-token'), 'gate');
    // The score floor is calibrated for the real model; this gate checks the text.
    fs.writeFileSync(path.join(dir, 'second-brain.json'), '{"relevanceFloor":0}');
    process.env.MONOMIND_HOOK_QUIET = '1';
    const hook = createRequire(import.meta.url)(HOOK) as Hook;
    let output = '';
    // The hook gives the server 250 ms; a loaded machine gets more attempts.
    for (
      let attempt = 0;
      attempt < 20 && !output.includes('Second Brain document store');
      attempt++
    ) {
      const lines: string[] = [];
      console.log = (...args: unknown[]) => {
        lines.push(args.join(' '));
      };
      await hook.handle({
        prompt,
        hookInput: { session_id: `gate-${attempt}` },
        CWD: store.root,
        isSimpleCommand: () => false,
        _buildKnowledgeSearchFn: () => async () => null,
        runWithTimeout: async (run: () => Promise<unknown>) => run(),
      });
      console.log = log;
      output = lines.join('\n');
    }
    expect(output, 'the hook did not answer from the document store').toContain(
      'from the Second Brain document store',
    );
    return output
      .split('\n')
      .filter((line) => line.startsWith('  • ['))
      .map((line) => line.replace(/^ {2}• \[[^\]]*\] (section: .*? — )?/, ''));
  } finally {
    console.log = log;
    if (quiet === undefined) delete process.env.MONOMIND_HOOK_QUIET;
    else process.env.MONOMIND_HOOK_QUIET = quiet;
    endpoint.close();
  }
}
