import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyFile } from '../../src/analysis/file-classifier.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { electronIpcAdapter } from '../../src/pipeline/phases/bridge-adapters/electron-ipc.js';
import { tauriAdapter } from '../../src/pipeline/phases/bridge-adapters/tauri.js';
import { closeDb, openDb } from '../../src/storage/db.js';
import type { PipelineContext } from '../../src/pipeline/types.js';

let root: string;
let db: ReturnType<typeof openDb>;

function write(rel: string, content: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mg-mts-phases-'));
  write(
    'src/server.mts',
    [
      'export function listItems() { return []; }',
      "app.get('/items', listItems);",
      "server.tool('ping_mts', 'ping tool', () => 'pong');",
    ].join('\n'),
  );
  write(
    'src/extra.cts',
    ['export function createItem() { return {}; }', "app.post('/items', createItem);"].join('\n'),
  );
  write(
    'src/schema.mts',
    "@Entity()\nexport class Account {\n  @Column()\n  email!: string;\n}\n",
  );
  write('src/main.mts', "ipcMain.handle('open_doc', () => true);\n");
  write('src/renderer.cts', "ipcRenderer.invoke('open_doc');\n");
  write('src/tauri-client.mts', "invoke('run_task');\n");
  write('src-tauri/src/lib.rs', '#[tauri::command]\npub fn run_task() {}\n');

  await buildAsync(root, { codeOnly: true, onProgress: () => {} });
  db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
}, 120_000);

afterAll(() => {
  if (db) closeDb(db);
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('.mts and .cts across pipeline phases and classifier', () => {
  it('classifies .mts and .cts as CODE', () => {
    expect(classifyFile('src/server.mts')).toBe('CODE');
    expect(classifyFile('src/extra.cts')).toBe('CODE');
  });

  it('extracts Route nodes from .mts and .cts files', () => {
    const routes = db
      .prepare("SELECT name, file_path, language FROM nodes WHERE label = 'Route' ORDER BY file_path")
      .all() as Array<{ name: string; file_path: string; language: string }>;
    expect(routes.some((r) => r.file_path === 'src/server.mts' && r.language === 'typescript')).toBe(
      true,
    );
    expect(routes.some((r) => r.file_path === 'src/extra.cts' && r.language === 'typescript')).toBe(
      true,
    );
  });

  it('extracts Tool nodes from .mts files', () => {
    const tools = db
      .prepare("SELECT name, file_path, language FROM nodes WHERE label = 'Tool'")
      .all() as Array<{ name: string; file_path: string; language: string }>;
    expect(
      tools.some(
        (t) => t.name === 'ping_mts' && t.file_path === 'src/server.mts' && t.language === 'typescript',
      ),
    ).toBe(true);
  });

  it('extracts ORM Entity nodes from .mts files', () => {
    const entities = db
      .prepare("SELECT name, file_path, language FROM nodes WHERE label = 'Entity'")
      .all() as Array<{ name: string; file_path: string; language: string }>;
    expect(
      entities.some((e) => e.file_path === 'src/schema.mts' && e.language === 'typescript'),
    ).toBe(true);
  });

  it('detects Electron IPC and Tauri bridge calls in .mts and .cts files', () => {
    const ctx = {
      repoPath: root,
      db,
      options: { maxFileSizeBytes: 1_048_576 },
    } as unknown as PipelineContext;
    const files = [
      'src/main.mts',
      'src/renderer.cts',
      'src/tauri-client.mts',
      'src-tauri/src/lib.rs',
    ];
    expect(electronIpcAdapter.findDefinitions(ctx, files).map((d) => d.key)).toContain('open_doc');
    expect(electronIpcAdapter.findCallSites(ctx, files).map((c) => c.key)).toContain('open_doc');
    expect(tauriAdapter.findCallSites(ctx, files).map((c) => c.key)).toContain('run_task');
  });
});
