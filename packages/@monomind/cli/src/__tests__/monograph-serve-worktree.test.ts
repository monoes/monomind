import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, insertNode, openDb } from '@monoes/monograph';
import { afterEach, describe, expect, it, vi } from 'vitest';

const serveCalls: Array<{ repoRoot?: string }> = [];
let stopActive: (() => Promise<void>) | undefined;

vi.mock('@monoes/monograph', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@monoes/monograph')>();
  return {
    ...actual,
    serveMonograph: async (options: Parameters<typeof actual.serveMonograph>[0]) => {
      serveCalls.push({ repoRoot: options.repoRoot });
      const { startServer } = await import('../../../monograph/src/web/server.js');
      const handle = await startServer({
        port: options.port,
        db: options.db,
        repoRoot: options.repoRoot,
      });
      stopActive = handle.stop;
      return { url: handle.url, status: 'started' as const };
    },
  };
});

import { monographServeTool } from '../mcp-tools/monograph/visualize-tools.js';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

describe('monograph_serve in a linked git worktree', () => {
  const originalCwdEnv = process.env.MONOMIND_CWD;

  afterEach(async () => {
    if (stopActive) {
      await stopActive();
      stopActive = undefined;
    }
    serveCalls.length = 0;
    if (originalCwdEnv === undefined) delete process.env.MONOMIND_CWD;
    else process.env.MONOMIND_CWD = originalCwdEnv;
  });

  it('passes the linked worktree source root so /api/file serves worktree content', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'monograph-serve-wt-'));
    const mainDir = join(baseDir, 'main');
    const wtDir = join(baseDir, 'wt');
    try {
      mkdirSync(join(mainDir, 'src'), { recursive: true });
      writeFileSync(join(mainDir, 'src', 'a.ts'), 'export const origin = "main";\n');

      git(mainDir, 'init', '-b', 'main');
      git(mainDir, 'add', '.');
      git(mainDir, 'commit', '-m', 'init');
      git(mainDir, 'worktree', 'add', '-b', 'feature', wtDir);

      // Edit file in linked worktree while sharing main checkout's index
      writeFileSync(join(wtDir, 'src', 'a.ts'), 'export const origin = "worktree";\n');

      mkdirSync(join(mainDir, '.monomind'), { recursive: true });
      const db = openDb(join(mainDir, '.monomind', 'monograph.db'));
      insertNode(db, {
        id: 'file:src/a.ts',
        label: 'File',
        name: 'a.ts',
        normLabel: 'ats',
        filePath: 'src/a.ts',
        isExported: false,
      });
      closeDb(db);

      // Start from a subdirectory inside the linked worktree to verify worktree root resolution
      process.env.MONOMIND_CWD = join(wtDir, 'src');

      const result = (await monographServeTool.handler({ port: 0, open: false })) as {
        content: Array<{ text?: string }>;
      };
      const message = result.content[0]?.text ?? '';
      const urlMatch = /http:\/\/127\.0\.0\.1:\d+\/\?[^\s]+/.exec(message);
      expect(urlMatch).not.toBeNull();
      const parsedUrl = new URL(urlMatch![0]);
      const token = parsedUrl.searchParams.get('token') ?? '';
      expect(token).toMatch(/^[0-9a-f]{64}$/);

      expect(serveCalls).toHaveLength(1);
      expect(serveCalls[0]?.repoRoot && realpathSync(serveCalls[0].repoRoot)).toBe(
        realpathSync(wtDir),
      );

      const unauth = await fetch(
        `${parsedUrl.origin}/api/file?path=${encodeURIComponent('src/a.ts')}`,
      );
      expect(unauth.status).toBe(401);

      const res = await fetch(
        `${parsedUrl.origin}/api/file?path=${encodeURIComponent('src/a.ts')}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { lines: Array<{ number: number; content: string }> };
      expect(body.lines[0]?.content).toBe('export const origin = "worktree";');
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
