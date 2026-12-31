import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, openDb } from '../../storage/db.js';
import { insertNode } from '../../storage/node-store.js';
import { readFileContent } from '../../web/api.js';
import { startServer } from '../../web/server.js';

describe('readFileContent', () => {
  let tmpDir: string;
  let filePath: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'api-file-test-'));
    filePath = join(tmpDir, 'sample.ts');
    writeFileSync(filePath, 'line1\nline2\nline3\nline4\nline5\n');
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns full file content with lines', () => {
    const result = readFileContent(filePath);
    expect(result.lines.length).toBe(5);
    expect(result.lines[0]).toEqual({ number: 1, content: 'line1' });
    expect(result.lines[4]).toEqual({ number: 5, content: 'line5' });
  });

  it('returns a slice when startLine and endLine provided', () => {
    const result = readFileContent(filePath, 2, 4);
    expect(result.lines.length).toBe(3);
    expect(result.lines[0]).toEqual({ number: 2, content: 'line2' });
    expect(result.lines[2]).toEqual({ number: 4, content: 'line4' });
  });

  it('throws for non-existent file', () => {
    expect(() => readFileContent('/nonexistent/path.ts')).toThrow();
  });

  it('result has totalLines field', () => {
    const result = readFileContent(filePath);
    expect(result.totalLines).toBe(5);
    expect(result.path).toBe(filePath);
  });
});

describe('GET /api/file repository containment', () => {
  let baseDir: string;
  let repoDir: string;
  let siblingDir: string;
  let outsideSkillsDir: string;
  let outsideAgentsDir: string;
  let outsideFile: string;
  let siblingFile: string;
  let db: ReturnType<typeof openDb>;
  let baseUrl: string;
  let authHeaders: Record<string, string>;
  let stopServer: () => Promise<void>;

  const authFetch = (path: string) => fetch(`${baseUrl}${path}`, { headers: authHeaders });

  beforeAll(async () => {
    baseDir = mkdtempSync(join(tmpdir(), 'api-file-route-'));
    repoDir = join(baseDir, 'repo');
    siblingDir = join(baseDir, 'repo-sibling');
    outsideSkillsDir = join(baseDir, 'external-skills', 'shared');
    outsideAgentsDir = join(baseDir, 'external-agents');
    mkdirSync(join(repoDir, 'src', 'sub'), { recursive: true });
    mkdirSync(join(repoDir, '.claude', 'skills'), { recursive: true });
    mkdirSync(join(repoDir, '.claude', 'agents'), { recursive: true });
    mkdirSync(join(repoDir, '.monomind'), { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    mkdirSync(outsideSkillsDir, { recursive: true });
    mkdirSync(outsideAgentsDir, { recursive: true });

    writeFileSync(join(repoDir, 'src', 'sample.ts'), 'export const a = 1;\nexport const b = 2;\n');
    writeFileSync(join(repoDir, 'src', 'unindexed.ts'), 'export const hidden = true;\n');
    writeFileSync(join(repoDir, '..dotfile.ts'), 'export const dot = 1;\n');
    outsideFile = join(baseDir, 'outside.txt');
    writeFileSync(outsideFile, 'outside content\n');
    siblingFile = join(siblingDir, 'sibling.txt');
    writeFileSync(siblingFile, 'sibling content\n');
    writeFileSync(join(siblingDir, 'unindexed-sibling.txt'), 'unindexed sibling\n');
    writeFileSync(join(outsideSkillsDir, 'SKILL.md'), '---\nname: shared\n---\nshared skill\n');
    writeFileSync(join(outsideSkillsDir, 'UNINDEXED.md'), 'not indexed skill file\n');
    writeFileSync(join(outsideAgentsDir, 'helper.md'), '---\nname: helper\n---\nshared agent\n');

    symlinkSync(join(repoDir, 'src', 'sample.ts'), join(repoDir, 'src', 'internal-link.ts'));
    symlinkSync(outsideFile, join(repoDir, 'src', 'outside-link.ts'));
    symlinkSync(outsideFile, join(repoDir, 'src', 'unindexed-outside-link.ts'));
    symlinkSync(siblingDir, join(repoDir, 'src', 'ext-dir'));
    symlinkSync(outsideSkillsDir, join(repoDir, '.claude', 'skills', 'shared'));
    symlinkSync(outsideAgentsDir, join(repoDir, '.claude', 'agents', 'ext'));

    db = openDb(join(repoDir, '.monomind', 'monograph.db'));
    const entries: Array<[string, string, 'File' | 'Folder' | 'Skill' | 'Agent']> = [
      ['f1', 'src/sample.ts', 'File'],
      ['f2', '..dotfile.ts', 'File'],
      ['f3', 'src/internal-link.ts', 'File'],
      ['f4', 'src/outside-link.ts', 'File'],
      ['f5', 'src/ext-dir/sibling.txt', 'File'],
      ['f6', '../outside.txt', 'File'],
      ['f7', outsideFile, 'File'],
      ['f8', '../repo-sibling/sibling.txt', 'File'],
      ['f9', 'src/deleted.ts', 'File'],
      ['d1', 'src', 'Folder'],
      ['d2', 'src/ext-dir', 'Folder'],
      ['sk1', '.claude/skills/shared/SKILL.md', 'Skill'],
      ['ag1', '.claude/agents/ext/helper.md', 'Agent'],
    ];
    for (const [id, filePath, label] of entries) {
      insertNode(db, {
        id,
        label,
        name: id,
        normLabel: id,
        filePath,
        isExported: false,
      });
    }

    const handle = await startServer({ port: 0, db });
    baseUrl = new URL(handle.url).origin;
    authHeaders = { Authorization: `Bearer ${handle.token}` };
    stopServer = handle.stop;
  });

  afterAll(async () => {
    await stopServer();
    closeDb(db);
    rmSync(baseDir, { recursive: true, force: true });
  });

  it('loads an indexed file inside the repo by relative path', async () => {
    const res = await authFetch(`/api/file?path=${encodeURIComponent('src/sample.ts')}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { lines: Array<{ number: number; content: string }> };
    expect(body.lines[0]).toEqual({ number: 1, content: 'export const a = 1;' });
  });

  it('loads an indexed file by absolute path and normalized relative path', async () => {
    const absRes = await authFetch(
      `/api/file?path=${encodeURIComponent(join(repoDir, 'src', 'sample.ts'))}`,
    );
    expect(absRes.status).toBe(200);

    const normRes = await authFetch(
      `/api/file?path=${encodeURIComponent('src/sub/../sample.ts')}&start=2&end=2`,
    );
    expect(normRes.status).toBe(200);
    const body = (await normRes.json()) as { lines: Array<{ number: number; content: string }> };
    expect(body.lines).toEqual([{ number: 2, content: 'export const b = 2;' }]);
  });

  it('loads an indexed file starting with double dots inside the repo', async () => {
    const res = await authFetch(`/api/file?path=${encodeURIComponent('..dotfile.ts')}`);
    expect(res.status).toBe(200);
  });

  it('loads an indexed symlink whose target stays inside the repo', async () => {
    const res = await authFetch(`/api/file?path=${encodeURIComponent('src/internal-link.ts')}`);
    expect(res.status).toBe(200);
  });

  it('rejects relative parent traversal outside the repo even if present in nodes', async () => {
    const res = await authFetch(`/api/file?path=${encodeURIComponent('../outside.txt')}`);
    expect(res.status).toBe(403);
  });

  it('rejects absolute paths outside the repo even if present in nodes', async () => {
    const res = await authFetch(`/api/file?path=${encodeURIComponent(outsideFile)}`);
    expect(res.status).toBe(403);
  });

  it('rejects sibling directory paths that share the repo prefix', async () => {
    const res = await authFetch(
      `/api/file?path=${encodeURIComponent('../repo-sibling/sibling.txt')}`,
    );
    expect(res.status).toBe(403);
  });

  it('serves indexed symlinked skill and agent files when path has no parent traversal', async () => {
    const skillRes = await authFetch(
      `/api/file?path=${encodeURIComponent('.claude/skills/shared/SKILL.md')}`,
    );
    expect(skillRes.status).toBe(200);
    const skillBody = (await skillRes.json()) as {
      lines: Array<{ number: number; content: string }>;
    };
    expect(skillBody.lines.some((l) => l.content === 'shared skill')).toBe(true);

    const agentRes = await authFetch(
      `/api/file?path=${encodeURIComponent('.claude/agents/ext/helper.md')}`,
    );
    expect(agentRes.status).toBe(200);
    const agentBody = (await agentRes.json()) as {
      lines: Array<{ number: number; content: string }>;
    };
    expect(agentBody.lines.some((l) => l.content === 'shared agent')).toBe(true);

    const absSkillRes = await authFetch(
      `/api/file?path=${encodeURIComponent(join(repoDir, '.claude', 'skills', 'shared', 'SKILL.md'))}`,
    );
    expect(absSkillRes.status).toBe(200);
  });

  it('does not follow an indexed source file that became a symlink to outside', async () => {
    const res = await authFetch('/api/file?path=src/outside-link.ts');
    expect(res.status).toBe(403);
  });

  it('rejects symlinked external paths that contain parent traversal segments', async () => {
    const viaParent = await authFetch(
      `/api/file?path=${encodeURIComponent('src/sub/../outside-link.ts')}`,
    );
    expect(viaParent.status).toBe(403);

    const viaSkillParent = await authFetch(
      `/api/file?path=${encodeURIComponent('.claude/skills/shared/../shared/SKILL.md')}`,
    );
    expect(viaSkillParent.status).toBe(403);

    const viaDirLinkParent = await authFetch(
      `/api/file?path=${encodeURIComponent('src/sub/../ext-dir/sibling.txt')}`,
    );
    expect(viaDirLinkParent.status).toBe(403);
  });

  it('rejects unindexed symlinks pointing outside the repo even if target is indexed or directory is symlinked', async () => {
    const unindexedLink = await authFetch(
      `/api/file?path=${encodeURIComponent('src/unindexed-outside-link.ts')}`,
    );
    expect(unindexedLink.status).toBe(403);

    const unindexedInExtDir = await authFetch(
      `/api/file?path=${encodeURIComponent('src/ext-dir/unindexed-sibling.txt')}`,
    );
    expect(unindexedInExtDir.status).toBe(403);

    const unindexedSkillFile = await authFetch(
      `/api/file?path=${encodeURIComponent('.claude/skills/shared/UNINDEXED.md')}`,
    );
    expect(unindexedSkillFile.status).toBe(403);

    const symlinkedDir = await authFetch(`/api/file?path=${encodeURIComponent('src/ext-dir')}`);
    expect(symlinkedDir.status).toBe(403);
  });

  it('rejects unindexed files inside the repo', async () => {
    const res = await authFetch(`/api/file?path=${encodeURIComponent('src/unindexed.ts')}`);
    expect(res.status).toBe(403);
  });

  it('rejects directory paths', async () => {
    const res = await authFetch(`/api/file?path=${encodeURIComponent('src')}`);
    expect(res.status).toBe(403);
  });

  it('returns 404 for an indexed file that no longer exists inside the repo', async () => {
    const res = await authFetch(`/api/file?path=${encodeURIComponent('src/deleted.ts')}`);
    expect(res.status).toBe(404);
  });

  it('returns 403 for a missing unindexed file inside the repo and 400 for null bytes', async () => {
    const missing = await authFetch(`/api/file?path=${encodeURIComponent('src/nope.ts')}`);
    expect(missing.status).toBe(403);

    const nul = await authFetch(`/api/file?path=${encodeURIComponent('src/sample.ts\0')}`);
    expect(nul.status).toBe(400);
  });

  it('respects an explicit repoRoot option on startServer', async () => {
    const standaloneDb = openDb(join(baseDir, 'standalone.db'));
    insertNode(standaloneDb, {
      id: 's1',
      label: 'File',
      name: 'sample.ts',
      normLabel: 'samplets',
      filePath: 'src/sample.ts',
      isExported: false,
    });
    insertNode(standaloneDb, {
      id: 's2',
      label: 'File',
      name: 'outside.txt',
      normLabel: 'outsidetxt',
      filePath: outsideFile,
      isExported: false,
    });
    const handle = await startServer({ port: 0, db: standaloneDb, repoRoot: repoDir });
    try {
      const origin = new URL(handle.url).origin;
      const headers = { Authorization: `Bearer ${handle.token}` };
      const ok = await fetch(`${origin}/api/file?path=${encodeURIComponent('src/sample.ts')}`, {
        headers,
      });
      expect(ok.status).toBe(200);
      const denied = await fetch(`${origin}/api/file?path=${encodeURIComponent(outsideFile)}`, {
        headers,
      });
      expect(denied.status).toBe(403);
    } finally {
      await handle.stop();
      closeDb(standaloneDb);
    }
  });
});
