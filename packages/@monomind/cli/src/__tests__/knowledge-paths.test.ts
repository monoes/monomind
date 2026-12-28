import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkIngestPath, checkRemovePath } from '../mcp-tools/knowledge-paths.js';

describe('knowledge-paths with MONOMIND_CWD distinct from process.cwd()', () => {
  const originalCwd = process.cwd();
  const originalMmCwd = process.env.MONOMIND_CWD;
  const originalBrain = process.env.MONOMIND_GLOBAL_BRAIN_DIR;
  let base = '';
  let dirA = '';
  let dirB = '';
  let brain = '';

  beforeAll(() => {
    base = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'mm-kn-cwd-')));
    dirA = join(base, 'project-a');
    dirB = join(base, 'project-b');
    brain = join(base, 'brain');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.mkdirSync(brain, { recursive: true });
    fs.writeFileSync(join(dirA, 'in-a.md'), 'Document inside MONOMIND_CWD.\n');
    fs.writeFileSync(join(dirB, 'in-b.md'), 'Document inside process.cwd().\n');

    process.env.MONOMIND_GLOBAL_BRAIN_DIR = brain;
    process.env.MONOMIND_CWD = dirA;
    process.chdir(dirB);
  });

  afterAll(async () => {
    const { shutdownBridge } = await import('../memory/memory-bridge.js');
    await shutdownBridge();
    process.chdir(originalCwd);
    if (originalMmCwd === undefined) delete process.env.MONOMIND_CWD;
    else process.env.MONOMIND_CWD = originalMmCwd;
    if (originalBrain === undefined) delete process.env.MONOMIND_GLOBAL_BRAIN_DIR;
    else process.env.MONOMIND_GLOBAL_BRAIN_DIR = originalBrain;
  });

  it('accepts an absolute path inside MONOMIND_CWD', () => {
    const fileA = join(dirA, 'in-a.md');
    const res = checkIngestPath(fileA, 'shared');
    expect(res.valid).toBe(true);
    expect(res.sanitized).toBe(fileA);
  });

  it('resolves a relative path against MONOMIND_CWD', () => {
    const res = checkIngestPath('in-a.md', 'shared');
    expect(res.valid).toBe(true);
    expect(res.sanitized).toBe(join(dirA, 'in-a.md'));
  });

  it('refuses an absolute path in process.cwd() when outside MONOMIND_CWD', () => {
    const res = checkIngestPath(join(dirB, 'in-b.md'), 'shared');
    expect(res.valid).toBe(false);
    expect(res.error).toMatch(/escape the current working directory/);
  });

  it('refuses a relative path that exists only in process.cwd(), not MONOMIND_CWD', () => {
    const res = checkIngestPath('in-b.md', 'shared');
    expect(res.valid).toBe(false);
  });

  it('checkRemovePath enforces MONOMIND_CWD rather than process.cwd()', () => {
    expect(checkRemovePath(join(dirA, 'in-a.md'), false).valid).toBe(true);
    expect(checkRemovePath(join(dirB, 'in-b.md'), false).valid).toBe(false);
  });

  it('knowledge_ingest and knowledge_remove resolve relative paths against MONOMIND_CWD, with cwd fallback on remove', async () => {
    const { knowledgeTools } = await import('../mcp-tools/knowledge-tools.js');
    const { ingestDocument } = await import('../knowledge/document-pipeline.js');
    const ingest = knowledgeTools.find((t) => t.name === 'knowledge_ingest')!;
    const remove = knowledgeTools.find((t) => t.name === 'knowledge_remove')!;
    const parse = (res: unknown) =>
      JSON.parse(String((res as { content: Array<{ text: string }> }).content[0].text)) as Record<
        string,
        unknown
      >;

    // Round-trip a relative path in MONOMIND_CWD (dirA) while cwd is dirB.
    const ingRes = parse(await ingest.handler({ path: 'in-a.md' }, {} as never));
    expect(ingRes.success).toBe(true);
    const remRes = parse(await remove.handler({ path: 'in-a.md' }, {} as never));
    expect(remRes.success).toBe(true);
    expect(remRes.filePath).toBe(join(dirA, 'in-a.md'));

    // Pre-existing record indexed under process.cwd() (dirB) remains removable via relative path fallback.
    const legacyB = join(dirB, 'in-b.md');
    const preIng = await ingestDocument(legacyB, 'shared', dirA);
    expect(preIng.error).toBeUndefined();
    const remLegacy = parse(await remove.handler({ path: 'in-b.md' }, {} as never));
    expect(remLegacy.success).toBe(true);
    expect(remLegacy.filePath).toBe(legacyB);
  });
});
