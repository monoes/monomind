import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startDashboard, tmp } from './dashboard-project-harness.js';

const posix = process.platform !== 'win32';
const q = encodeURIComponent;

let dir: string;
let outside: string;
let dash: Awaited<ReturnType<typeof startDashboard>>;

beforeEach(async () => {
  dir = tmp('dash-org-files-');
  outside = tmp('dash-org-files-out-');
  mkdirSync(join(dir, '.monomind', 'orgs'), { recursive: true });
  mkdirSync(join(dir, '.claude', 'agents', 'team'), { recursive: true });
  writeFileSync(
    join(dir, '.monomind', 'orgs', 'acme.json'),
    JSON.stringify({
      name: 'acme',
      roles: [
        { id: 'coder', agent_type: 'dev-agent' },
        { id: 'lead', instructions_file: '.claude/agents/team/lead-guide.md' },
      ],
    }),
  );
  writeFileSync(join(dir, '.claude', 'agents', 'coder.md'), '# Coder Agent\n');
  writeFileSync(join(dir, '.claude', 'agents', 'team', 'lead-guide.md'), '# Lead Guide\n');
  writeFileSync(join(dir, '.claude', 'agents', 'unlisted.md'), '# Unlisted\n');
  writeFileSync(join(dir, '.claude', 'agents', 'notes.txt'), 'not markdown\n');

  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  dash = await startDashboard(dir);
});

afterEach(() => {
  dash.close();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('GET /api/file-content for listed org agent files', () => {
  const read = (file: string) =>
    dash.send('GET', `/api/file-content?dir=${q(dir)}&path=${q(file)}`);

  it('serves agent .md files listed by GET /api/org/:name/files', async () => {
    const listRes = await dash.send('GET', `/api/org/acme/files?dir=${q(dir)}`);
    expect(listRes.status).toBe(200);
    const listed = JSON.parse(listRes.text) as Array<{ path: string; type: string }>;
    const agentFiles = listed.filter((f) => f.type === 'agent-definition');
    expect(agentFiles.length).toBe(2);

    for (const f of agentFiles) {
      const r = await read(f.path);
      expect(r.status, f.path).toBe(200);
      expect(r.text).toContain('# ');
    }
  }, 30_000);

  it('rejects unlisted files under .claude/agents with 403', async () => {
    for (const rel of ['unlisted.md', 'notes.txt']) {
      const r = await read(join(dir, '.claude', 'agents', rel));
      expect(r.status, rel).toBe(403);
    }
  }, 30_000);

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)(
    'rejects a listed agent file that symlinks outside .claude/agents',
    async () => {
      const secret = join(outside, 'secret.md');
      writeFileSync(secret, 'SECRET-CONTENT');
      const link = join(dir, '.claude', 'agents', 'dev-agent.md');
      symlinkSync(secret, link);

      const r = await read(link);
      expect(r.status).toBe(403);
      expect(r.text).not.toContain('SECRET-CONTENT');
    },
    30_000,
  );

  it('rejects agent files referenced only by backup org configs (invalid org name)', async () => {
    writeFileSync(
      join(dir, '.monomind', 'orgs', 'acme.backup.json'),
      JSON.stringify({ name: 'acme', roles: [{ id: 'former' }] }),
    );
    const former = join(dir, '.claude', 'agents', 'former.md');
    writeFileSync(former, '# Former Agent\n');

    const r = await read(former);
    expect(r.status).toBe(403);
  }, 30_000);

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)(
    'serves agent files listed by a symlinked org config',
    async () => {
      const targetCfg = join(outside, 'beta.json');
      writeFileSync(targetCfg, JSON.stringify({ name: 'beta', roles: [{ id: 'sym' }] }));
      symlinkSync(targetCfg, join(dir, '.monomind', 'orgs', 'beta.json'));
      const symAgent = join(dir, '.claude', 'agents', 'sym.md');
      writeFileSync(symAgent, '# Sym Agent\n');

      const listRes = await dash.send('GET', `/api/org/beta/files?dir=${q(dir)}`);
      expect(listRes.status).toBe(200);
      const listed = JSON.parse(listRes.text) as Array<{ path: string; type: string }>;
      expect(listed.some((f) => f.path === symAgent)).toBe(true);

      const r = await read(symAgent);
      expect(r.status).toBe(200);
      expect(r.text).toContain('# Sym Agent');
    },
    30_000,
  );

  it('ignores malformed roles in one org config without breaking list or file-content for others', async () => {
    writeFileSync(
      join(dir, '.monomind', 'orgs', 'aaa-broken.json'),
      JSON.stringify({ name: 'aaa-broken', roles: [null, { id: 5 }, { instructions_file: 5 }] }),
    );

    const brokenList = await dash.send('GET', `/api/org/aaa-broken/files?dir=${q(dir)}`);
    expect(brokenList.status).toBe(200);

    const acmeList = await dash.send('GET', `/api/org/acme/files?dir=${q(dir)}`);
    expect(acmeList.status).toBe(200);

    const r = await read(join(dir, '.claude', 'agents', 'coder.md'));
    expect(r.status).toBe(200);
    expect(r.text).toContain('# Coder Agent');
  }, 30_000);
});

describe('mastermind session routes with .jsonl session files', () => {
  it('reads data/sessions/<id>.jsonl in session and trace endpoints', async () => {
    const sessDir = join(dir, 'data', 'sessions');
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(
      join(sessDir, '_index.json'),
      JSON.stringify([
        {
          id: 'sess-123',
          ts: 1700000000000,
          prompt: 'check routes',
          status: 'complete',
          domains: ['cli'],
        },
      ]),
    );
    writeFileSync(
      join(sessDir, 'sess-123.jsonl'),
      `${JSON.stringify({ type: 'session:start', ts: 1700000000000, prompt: 'check routes' })}\n${JSON.stringify({ type: 'session:complete', ts: 1700000005000, status: 'complete', domains: ['cli'] })}\n`,
    );

    const sessRes = await dash.send('GET', '/api/mastermind/session/sess-123');
    expect(sessRes.status).toBe(200);
    const sess = JSON.parse(sessRes.text);
    expect(sess).toMatchObject({ id: 'sess-123', prompt: 'check routes', status: 'complete' });
    expect(sess.events).toHaveLength(2);

    const traceRes = await dash.send('GET', '/api/mastermind/session/sess-123/trace');
    expect(traceRes.status).toBe(200);
    expect(traceRes.text).toContain('# Mastermind Session Trace: sess-123');
    expect(traceRes.text).toContain('SESSION START');
    expect(traceRes.text).toContain('SESSION COMPLETE');
  }, 30_000);

  it('falls back to legacy data/sessions/<id>.json when no .jsonl exists', async () => {
    const sessDir = join(dir, 'data', 'sessions');
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(
      join(sessDir, 'old-1.json'),
      JSON.stringify({
        id: 'old-1',
        ts: 1700000000000,
        prompt: 'legacy session',
        status: 'complete',
        domains: ['core'],
        events: [{ type: 'session:start', ts: 1700000000000, prompt: 'legacy session' }],
      }),
    );

    const sessRes = await dash.send('GET', '/api/mastermind/session/old-1');
    expect(sessRes.status).toBe(200);
    expect(JSON.parse(sessRes.text)).toMatchObject({
      id: 'old-1',
      prompt: 'legacy session',
      status: 'complete',
    });

    const traceRes = await dash.send('GET', '/api/mastermind/session/old-1/trace');
    expect(traceRes.status).toBe(200);
    expect(traceRes.text).toContain('# Mastermind Session Trace: old-1');
    expect(traceRes.text).toContain('legacy session');
  }, 30_000);

  it('derives session status from events when _index.json has no entry', async () => {
    const sessDir = join(dir, 'data', 'sessions');
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(
      join(sessDir, 'unindexed-1.jsonl'),
      `${JSON.stringify({ type: 'session:start', ts: 1700000000000, prompt: 'no index' })}\n${JSON.stringify({ type: 'session:complete', ts: 1700000004000, status: 'failed' })}\n`,
    );

    const sessRes = await dash.send('GET', '/api/mastermind/session/unindexed-1');
    expect(sessRes.status).toBe(200);
    expect(JSON.parse(sessRes.text)).toMatchObject({
      id: 'unindexed-1',
      status: 'failed',
    });

    const traceRes = await dash.send('GET', '/api/mastermind/session/unindexed-1/trace');
    expect(traceRes.status).toBe(200);
    expect(traceRes.text).toContain('**Status:** failed');
  }, 30_000);
});
