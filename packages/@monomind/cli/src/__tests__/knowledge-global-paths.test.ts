/**
 * `knowledge_ingest` and `knowledge_remove` on the global brain (#902).
 *
 * Both tools refused every path outside the working directory, and global-brain
 * documents normally live outside it: in another project, or in the global
 * brain directory. The path guard is a security boundary, so it widens only as
 * far as the global store needs:
 * - remove accepts exactly the path of a document the global store indexed;
 * - ingest also accepts files inside the global brain directory.
 * Traversal, symlinks pointing elsewhere, unindexed paths and files in other
 * projects stay refused.
 *
 * Runs against throwaway stores: chdir into a temp project plus
 * MONOMIND_GLOBAL_BRAIN_DIR, with a sibling temp dir as "another project".
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MCPToolResult } from '../mcp-tools/types.js';

const ORIGINAL_CWD = process.cwd();
// Creating symlinks needs elevated rights on Windows.
const posix = process.platform !== 'win32';
const ORIGINAL_GLOBAL = process.env.MONOMIND_GLOBAL_BRAIN_DIR;
const ORIGINAL_MM_CWD = process.env.MONOMIND_CWD;
let BASE = '';
let PROJECT = '';
let OTHER = '';
let BRAIN = '';

beforeAll(() => {
  // realpath: on macOS the temp dir sits behind the /var -> /private/var link.
  BASE = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'mm-kn-global-')));
  PROJECT = join(BASE, 'project');
  OTHER = join(BASE, 'other-project');
  BRAIN = join(BASE, 'global-brain');
  for (const dir of [join(PROJECT, '.monomind'), OTHER, BRAIN])
    fs.mkdirSync(dir, { recursive: true });
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = BRAIN;
  delete process.env.MONOMIND_CWD;
  process.chdir(PROJECT);
});

afterAll(() => {
  process.chdir(ORIGINAL_CWD);
  if (ORIGINAL_GLOBAL === undefined) delete process.env.MONOMIND_GLOBAL_BRAIN_DIR;
  else process.env.MONOMIND_GLOBAL_BRAIN_DIR = ORIGINAL_GLOBAL;
  if (ORIGINAL_MM_CWD !== undefined) process.env.MONOMIND_CWD = ORIGINAL_MM_CWD;
  try {
    fs.rmSync(BASE, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

const call = async (
  name: string,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  const { knowledgeTools } = await import('../mcp-tools/knowledge-tools.js');
  const tool = knowledgeTools.find((t) => t.name === name);
  if (!tool) throw new Error(`${name} is not registered`);
  const result = (await tool.handler(input)) as MCPToolResult;
  return JSON.parse(String(result.content[0].text));
};

const globalPaths = async (): Promise<string[]> => {
  const { listDocuments } = await import('../knowledge/document-pipeline.js');
  return listDocuments(BRAIN, 'global').map((d) => d.filePath);
};

/** What `monomind doc ingest --global` run in another project leaves behind. */
const indexGlobally = async (file: string, text: string): Promise<void> => {
  fs.writeFileSync(file, text);
  const { ingestDocument } = await import('../knowledge/document-pipeline.js');
  const result = await ingestDocument(file, 'global');
  expect(result.error).toBeUndefined();
  expect(await globalPaths()).toContain(file);
};

describe('knowledge_remove with global: true', () => {
  it('removes a global document that lives outside the project', async () => {
    const file = join(OTHER, 'listed.md');
    await indexGlobally(file, 'Bearing preload chart kept in the personal brain.\n');

    const res = await call('knowledge_remove', { path: file, global: true });
    expect(res.success).toBe(true);
    expect(res.store).toBe('global');
    expect(await globalPaths()).not.toContain(file);
  });

  it('refuses an outside path the global store has not indexed', async () => {
    const file = join(OTHER, 'unlisted.md');
    fs.writeFileSync(file, 'Never ingested.\n');
    const res = await call('knowledge_remove', { path: file, global: true });
    expect(res.success).toBe(false);
    expect(String(res.error)).toMatch(/Not indexed/);
  });

  it('refuses a traversal path, even one that resolves to an indexed document', async () => {
    const file = join(OTHER, 'traversal-target.md');
    await indexGlobally(file, 'Shaft runout tolerances.\n');

    const res = await call('knowledge_remove', {
      path: `${PROJECT}/../other-project/traversal-target.md`, // not join(): it drops the '..'
      global: true,
    });
    expect(res.success).toBe(false);
    expect(String(res.error)).toMatch(/traversal/);
    expect(await globalPaths()).toContain(file);
  });

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)(
    'refuses a symlink to an indexed document: only the indexed path itself matches',
    async () => {
      const file = join(OTHER, 'linked-target.md');
      await indexGlobally(file, 'Coupling alignment notes.\n');
      const link = join(PROJECT, 'alias.md');
      fs.symlinkSync(file, link);

      const res = await call('knowledge_remove', { path: link, global: true });
      expect(res.success).toBe(false);
      expect(String(res.error)).toMatch(/Not indexed/);
      expect(await globalPaths()).toContain(file);
    },
  );

  it('still refuses an outside path without global, pointing at global: true when it is listed there', async () => {
    const file = join(OTHER, 'needs-flag.md');
    await indexGlobally(file, 'Gasket compression set data.\n');

    const res = await call('knowledge_remove', { path: file });
    expect(res.success).toBe(false);
    expect(String(res.error)).toMatch(/escape the current working directory/);
    expect(String(res.error)).toContain('global: true');
    expect(await globalPaths()).toContain(file);
  });

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)(
    'refuses, in the project store, a relative symlink that points outside',
    async () => {
      const file = join(OTHER, 'rel-remove-target.md');
      fs.writeFileSync(file, 'Outside the project.\n');
      fs.symlinkSync(file, join(PROJECT, 'rel-remove-link.md'));

      const res = await call('knowledge_remove', { path: 'rel-remove-link.md' });
      expect(res.success).toBe(false);
      expect(String(res.error)).toMatch(/escape the current working directory/);
    },
  );

  it('does not suggest global: true for an outside path neither store has', async () => {
    const res = await call('knowledge_remove', { path: join(OTHER, 'nowhere.md') });
    expect(res.success).toBe(false);
    expect(String(res.error)).toMatch(/escape the current working directory/);
    expect(String(res.error)).not.toContain('global');
  });
});

describe('knowledge_ingest with scope global', () => {
  it('ingests a file inside the global brain directory', async () => {
    const dir = join(BRAIN, 'notes');
    fs.mkdirSync(dir, { recursive: true });
    const file = join(dir, 'brain-note.md');
    fs.writeFileSync(file, 'Lubrication intervals for the test rig.\n');

    const res = await call('knowledge_ingest', { path: file, scope: 'global' });
    expect(res.success).toBe(true);
    expect(await globalPaths()).toContain(file);
  });

  it('still ingests a project file into the global store', async () => {
    const file = join(PROJECT, 'project-note.md');
    fs.writeFileSync(file, 'Torque sequence for the housing bolts.\n');
    const res = await call('knowledge_ingest', { path: file, scope: 'global' });
    expect(res.success).toBe(true);
    expect(await globalPaths()).toContain(file);
  });

  it('refuses a file in another project', async () => {
    const file = join(OTHER, 'foreign.md');
    fs.writeFileSync(file, 'Another project, not named for this store.\n');
    const res = await call('knowledge_ingest', { path: file, scope: 'global' });
    expect(res.success).toBe(false);
    expect(await globalPaths()).not.toContain(file);
  });

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)(
    'refuses a symlink inside the project that points to another project',
    async () => {
      const file = join(OTHER, 'linked-foreign.md');
      fs.writeFileSync(file, 'Reached only through a link.\n');
      const link = join(PROJECT, 'foreign-link.md');
      fs.symlinkSync(file, link);

      const res = await call('knowledge_ingest', { path: link, scope: 'global' });
      expect(res.success).toBe(false);
      const paths = await globalPaths();
      expect(paths).not.toContain(link);
      expect(paths).not.toContain(file);
    },
  );

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)(
    'refuses a symlink inside the global brain directory that points to another project',
    async () => {
      const file = join(OTHER, 'brain-linked.md');
      fs.writeFileSync(file, 'Linked into the brain directory.\n');
      const link = join(BRAIN, 'brain-link.md');
      fs.symlinkSync(file, link);

      const res = await call('knowledge_ingest', { path: link, scope: 'global' });
      expect(res.success).toBe(false);
      expect(await globalPaths()).not.toContain(link);
    },
  );

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)(
    'refuses a relative symlink in the project that points outside, for both stores',
    async () => {
      const file = join(OTHER, 'rel-ingest-target.md');
      fs.writeFileSync(file, 'Reached through a relative link.\n');
      fs.symlinkSync(file, join(PROJECT, 'rel-ingest-link.md'));

      for (const scope of ['shared', 'global']) {
        const res = await call('knowledge_ingest', { path: 'rel-ingest-link.md', scope });
        expect(res.success, scope).toBe(false);
        expect(String(res.error), scope).toMatch(/(escape|inside) the current working directory/);
      }
      const { listDocuments } = await import('../knowledge/document-pipeline.js');
      const projectPaths = listDocuments(PROJECT, 'shared').map((d) => d.filePath);
      expect(projectPaths).not.toContain(join(PROJECT, 'rel-ingest-link.md'));
      expect(await globalPaths()).not.toContain(join(PROJECT, 'rel-ingest-link.md'));
    },
  );

  it('still ingests a relative path in the project', async () => {
    fs.writeFileSync(join(PROJECT, 'rel-plain.md'), 'Plain relative document.\n');
    const res = await call('knowledge_ingest', { path: 'rel-plain.md' });
    expect(res.success).toBe(true);
  });

  it('refuses traversal out of the global brain directory', async () => {
    const file = join(OTHER, 'escape.md');
    fs.writeFileSync(file, 'Reached through dot-dot.\n');
    const res = await call('knowledge_ingest', {
      path: `${BRAIN}/../other-project/escape.md`,
      scope: 'global',
    });
    expect(res.success).toBe(false);
    expect(String(res.error)).toMatch(/traversal/);
  });

  it('keeps the project store to the working directory', async () => {
    const dir = join(BRAIN, 'notes');
    fs.mkdirSync(dir, { recursive: true });
    const file = join(dir, 'not-for-project.md');
    fs.writeFileSync(file, 'Global brain file, project scope.\n');
    const res = await call('knowledge_ingest', { path: file });
    expect(res.success).toBe(false);
    expect(String(res.error)).toMatch(/escape the current working directory/);
  });
});
