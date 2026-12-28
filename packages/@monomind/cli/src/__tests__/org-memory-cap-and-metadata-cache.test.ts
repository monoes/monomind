import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendMetadata, readMetadata } from '../knowledge/document-metadata-log.js';
import { shutdownBridge } from '../memory/memory-bridge-backend.js';
import { BRIDGE_MAX_VALUE_LEN } from '../memory/memory-bridge-core.js';
import { orgMemoryDbPath, orgMemoryNamespace, rememberOrgMemory } from '../orgrt/org-memory.js';
import type { OrgDef } from '../orgrt/types.js';

describe('org_remember length cap and metadata log memoization', () => {
  const originalCwd = process.cwd();
  const originalMmCwd = process.env.MONOMIND_CWD;
  let root = '';

  const def = {
    name: 'testorg',
    goal: 'verify org memory cap',
    roles: [],
    run_config: {},
  } as unknown as OrgDef;

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'mm-orgcap-')));
    fs.mkdirSync(join(root, '.monomind'), { recursive: true });
    process.env.MONOMIND_CWD = root;
    process.chdir(root);
  });

  afterAll(async () => {
    await shutdownBridge();
    process.chdir(originalCwd);
    if (originalMmCwd === undefined) delete process.env.MONOMIND_CWD;
    else process.env.MONOMIND_CWD = originalMmCwd;
  });

  it('stores an 18,000-char org_remember entry truncated to BRIDGE_MAX_VALUE_LEN instead of refusing it', async () => {
    const longContent = 'x'.repeat(18_000);
    const reply = await rememberOrgMemory(
      root,
      'testorg',
      def,
      'lead',
      longContent,
      'org',
      'run-1',
    );
    expect(reply).toBe('Remembered (org scope).');

    const { bridgeListEntries } = await import('../memory/memory-bridge.js');
    const listed = await bridgeListEntries({
      namespace: orgMemoryNamespace('testorg', def),
      dbPath: orgMemoryDbPath(root),
      limit: 10,
    });
    expect(listed?.entries).toHaveLength(1);
    expect(listed?.entries[0].content.length).toBe(BRIDGE_MAX_VALUE_LEN);
  });

  it('memoizes readMetadata when the metadata log file is unchanged and invalidates on append', () => {
    const docRoot = join(root, 'meta-proj');
    fs.mkdirSync(join(docRoot, '.monomind', 'knowledge'), { recursive: true });
    appendMetadata(docRoot, {
      filePath: join(docRoot, 'a.md'),
      scope: 'shared',
      contentHash: 'hash-a',
      chunkCount: 2,
      indexedAt: '2026-01-01T00:00:00.000Z',
      size: 120,
    });

    const first = readMetadata(docRoot);
    expect(first).toHaveLength(1);

    const second = readMetadata(docRoot);
    expect(second).toHaveLength(1);
    expect(second).not.toBe(first);
    expect(second[0]).toBe(first[0]);

    appendMetadata(docRoot, {
      filePath: join(docRoot, 'b.md'),
      scope: 'shared',
      contentHash: 'hash-b',
      chunkCount: 3,
      indexedAt: '2026-01-02T00:00:00.000Z',
      size: 240,
    });
    const third = readMetadata(docRoot);
    expect(third).toHaveLength(2);
  });
});
