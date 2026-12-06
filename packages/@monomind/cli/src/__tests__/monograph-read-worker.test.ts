/**
 * #880: the read worker. It answers the reads the server sends it, a death
 * fails its reads over to the server process with a note, and it never keeps
 * the process alive.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

type Client = typeof import('../mcp-tools/monograph/read-client.js');

const GONE = /Read in the server process: the read worker is gone/;

let dir: string;
let repo: string;
let dbPath: string;
let shim: string;
let prevPath: string | undefined;
let client: Client;

/** A read-client with a state of its own, as a server that just started has. */
async function freshClient(): Promise<Client> {
  vi.resetModules();
  client = await import('../mcp-tools/monograph/read-client.js');
  return client;
}

const query = () =>
  client.readIndex('query', { dbPath, input: { query: 'helper', expandNeighbors: false } });

/** A read that waits a second in git, so the worker can be stopped while it is pending. */
function slowRead() {
  process.env.PATH = `${shim}:${prevPath}`;
  const read = client.readIndex('staleness', { dbPath, root: repo });
  return read.finally(() => {
    process.env.PATH = prevPath;
  });
}

/** Stops the worker while `read` waits for it. */
async function killDuring<T>(read: Promise<T>): Promise<T> {
  await vi.waitFor(() => expect(client._readWorker()).not.toBeNull());
  await new Promise((r) => setTimeout(r, 200)); // the request is in the worker
  await client._readWorker()?.terminate();
  return read;
}

beforeAll(async () => {
  prevPath = process.env.PATH;
  dir = mkdtempSync(join(tmpdir(), 'mg-read-worker-'));
  repo = join(dir, 'repo');
  shim = join(dir, 'bin');
  dbPath = join(repo, '.monomind', 'monograph.db');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(shim);
  writeFileSync(join(repo, '.gitignore'), '.monomind/\n');
  writeFileSync(join(repo, 'src/util.ts'), 'export function helper() {}\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
      cwd: repo,
      stdio: 'ignore',
    });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'one');
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(shim, 'git'), `#!/bin/sh\nsleep 1\nexec "${realGit}" "$@"\n`);
  chmodSync(join(shim, 'git'), 0o755);
  const { buildAsync } = await import('@monoes/monograph');
  await buildAsync(repo, { codeOnly: true, onProgress: () => {} });
}, 120_000);

afterEach(async () => {
  process.env.PATH = prevPath;
  await client?.closeReadWorker();
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the read worker', () => {
  it('answers as the same read in the server process would', async () => {
    await freshClient();
    const { openDb, closeDb } = await import('@monoes/monograph');
    const { runQuery } = await import('../mcp-tools/monograph/query-reads.js');
    const db = openDb(dbPath, { fileMustExist: true });
    let here: string;
    try {
      here = await runQuery(db, { query: 'helper', expandNeighbors: false }, null);
    } finally {
      closeDb(db);
    }

    const { value, note } = await query();

    expect(value).toContain('helper');
    expect(value).toBe(here);
    expect(note).toBe('');
  });

  it('answers reads sent together, each with its own answer', async () => {
    await freshClient();
    const [found, built, report] = await Promise.all([
      query(),
      client.readIndex('indexedAt', { dbPath }),
      client.readIndex('staleness', { dbPath, root: repo }),
    ]);
    expect(found.value).toContain('helper');
    expect(built.value).toMatch(/^\d{4}-/);
    expect(report.value.state).toBe('fresh');
  });

  it('passes a failed read on as an error and keeps serving', async () => {
    await freshClient();
    await expect(
      client.readIndex('indexedAt', { dbPath: join(dir, 'missing.db') }),
    ).rejects.toThrow(/does not exist/);
    expect((await query()).note).toBe('');
  });
});

// reason: the slow-git shim is a POSIX shell script on PATH
describe.skipIf(process.platform === 'win32')('a read worker that dies', () => {
  it('fails its pending read over to the server process, and the next read starts a new one', async () => {
    await freshClient();
    await query();
    const first = client._readWorker();

    const { value, note } = await killDuring(slowRead());

    expect(value.state).toBe('fresh');
    expect(note).toMatch(GONE);
    expect((await query()).note).toBe('');
    expect(client._readWorker()).not.toBe(first);
  }, 30_000);

  it('is not started again after dying three times in a row', async () => {
    await freshClient();
    for (let i = 0; i < 3; i++) expect((await killDuring(slowRead())).note).toMatch(GONE);

    const { value, note } = await query();

    expect(value).toContain('helper');
    expect(note).toMatch(/stopped 3 times/);
    expect(client._readWorker()).toBeNull();
  }, 30_000);
});

describe('a process that used the read worker', () => {
  it('exits by itself once nothing else is left to do', () => {
    const tsx = pathToFileURL(
      join(createRequire(import.meta.url).resolve('tsx/package.json'), '..', 'dist/loader.mjs'),
    ).href;
    const readClient = fileURLToPath(
      new URL('../mcp-tools/monograph/read-client.ts', import.meta.url),
    );
    const script = `
      const { readIndex } = await import(${JSON.stringify(pathToFileURL(readClient).href)});
      const { value, note } = await readIndex('indexedAt', { dbPath: ${JSON.stringify(dbPath)} });
      process.stdout.write(String(Boolean(value)) + note);
    `;
    const started = Date.now();
    const r = spawnSync(process.execPath, ['--import', tsx, '--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(r.signal, r.stderr).toBeNull();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('true');
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 70_000);
});
