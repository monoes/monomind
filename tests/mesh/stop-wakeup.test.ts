import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { meshCall } from '../../packages/@monomind/cli/src/mesh/client.js';
import { MeshHub } from '../../packages/@monomind/cli/src/mesh/hub.js';

const HOOK = join(__dirname, '../../.claude/helpers/mesh-inbox.cjs');
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const hello = (sessionId: string, alias: string) => ({
  op: 'hello',
  id: `h-${sessionId}`,
  tier: 'session',
  runtime: 'claude-code',
  pid: 4242,
  project: 'p1',
  projectPath: '/w/p1',
  sessionId,
  alias,
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-stop-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const hub = await MeshHub.start({ dir, host: 'h', isAlive: () => true });
  cleanups.push(() => hub.stop());
  const a = await meshCall(hello('sa', 'alpha'), { dir });
  const b = await meshCall(hello('sb', 'beta'), { dir });
  mkdirSync(join(dir, 'sessions'), { recursive: true, mode: 0o700 });
  const sessionFile = join(dir, 'sessions', `${process.pid}.json`);
  writeFileSync(sessionFile, JSON.stringify({ addr: b.addr, key: b.key, alias: 'beta' }));
  return { dir, a, b, sessionFile };
}

const runHook = (dir: string, args: string[] = [], env: Record<string, string | undefined> = {}) =>
  new Promise<{ stdout: string; code: number | null }>((resolve) => {
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env, MONOMIND_MESH_DIR: dir };
    // Clear CI/unattended vars from the test runner env unless explicitly set by the test
    delete mergedEnv.CI;
    delete mergedEnv.MONOMIND_HEADLESS;
    delete mergedEnv.MONOMIND_ORG_ROLE;
    delete mergedEnv.MONOMIND_ORG_NAME;
    delete mergedEnv.MONOMIND_SDK_AGENT;
    delete mergedEnv.MONOMIND_AGENT_EXEC;
    delete mergedEnv.CLAUDE_CODE_ENTRYPOINT;
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete mergedEnv[k];
      else mergedEnv[k] = v;
    }
    const child = execFile(process.execPath, [HOOK, ...args], { env: mergedEnv }, (_err, stdout) =>
      resolve({ stdout, code: child.exitCode }),
    );
  });

type Session = Awaited<ReturnType<typeof setup>>;

const send = (s: Session, id: string, kind: string, body: string, extra = {}) =>
  meshCall(
    { op: 'send', id, addr: s.a.addr, key: s.a.key, to: 'beta', kind, body, ...extra },
    { dir: s.dir },
  );

describe('mesh-inbox.cjs --on-stop limits', () => {
  it('stays silent under CI, headless, unattended org/SDK runs and opt-out', async () => {
    const s = await setup();
    await send(s, 'd1', 'ask', 'anyone there?');
    for (const env of [
      { CI: '1' },
      { MONOMIND_ORG_ROLE: 'lead' },
      { MONOMIND_SDK_AGENT: '1' },
      { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' },
      { MONOMIND_MESH_STOP_WAKEUP: 'off' },
    ]) {
      expect((await runHook(s.dir, ['--on-stop'], env)).stdout).toBe('');
    }
    expect((await runHook(s.dir, ['--on-stop'], { CI: 'false' })).stdout).toContain(
      'anyone there?',
    );
  });

  it('caps consecutive wakeups at 3 until a user prompt resets the count', async () => {
    const s = await setup();
    for (let i = 1; i <= 4; i++) {
      await send(s, `ask-${i}`, 'ask', `question ${i}`);
      const out = (await runHook(s.dir, ['--on-stop'])).stdout;
      if (i <= 3) expect(out).toContain(`question ${i}`);
      else expect(out).toBe('');
    }
    expect((await runHook(s.dir)).stdout).toContain('question 4');
    await send(s, 'ask-5', 'ask', 'question 5');
    expect((await runHook(s.dir, ['--on-stop'])).stdout).toContain('question 5');
  });

  it('does not wake for a thread at the hop limit', async () => {
    const s = await setup();
    const env = { MONOMIND_MESH_MAX_HOPS: '1' };
    const root = await send(s, 'r', 'say', 'root');
    await send(s, 'p', 'ask', 'ping-pong', { replyTo: root.seq });
    expect((await runHook(s.dir, ['--on-stop'], env)).stdout).toBe('');
  });

  it('never marks an ask read without showing it', async () => {
    const s = await setup();
    const env = { MONOMIND_MESH_MAX_HOPS: '1' };
    const root = await send(s, 'r', 'say', 'root');
    await send(s, 'p', 'ask', 'deep ask', { replyTo: root.seq });
    await send(s, 'f', 'ask', 'fresh ask');
    const { reason } = JSON.parse((await runHook(s.dir, ['--on-stop'], env)).stdout);
    expect(reason).toContain('fresh ask');
    expect(reason).toContain('deep ask');
    const rest = await meshCall(
      { op: 'inbox', id: 'rest', addr: s.b.addr, key: s.b.key },
      { dir: s.dir },
    );
    expect((rest.messages as Array<{ body: string }>).map((m) => m.body)).toEqual(['root']);
  });

  it('leaves mail alone on a hub too old to filter by kind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mesh-old-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'sessions'));
    writeFileSync(join(dir, 'sessions', `${process.pid}.json`), '{"addr":"h/p/s","key":"k"}');
    const requests: Array<{ peek?: boolean }> = [];
    const old = createServer((sock) =>
      sock.on('data', (d) => {
        requests.push(JSON.parse(String(d)));
        const messages = [
          { seq: 1, from: 'x', kind: 'say', body: 'fyi' },
          { seq: 2, from: 'x', kind: 'ask', body: 'q' },
        ];
        sock.write(`${JSON.stringify({ ok: true, messages, more: 0 })}\n`);
      }),
    );
    await new Promise<void>((r) => old.listen(join(dir, 'hub.sock'), r));
    cleanups.push(() => void old.close());
    expect((await runHook(dir, ['--on-stop'])).stdout).toBe('');
    expect(requests.filter((r) => !r.peek)).toEqual([]);
  });
});

describe('mesh-inbox.cjs --on-stop', () => {
  it('outputs Claude Stop block decision for ask messages, skips say, and disables under CI/headless', async () => {
    const { dir, a } = await setup();

    // say-only -> silent
    await meshCall(
      { op: 'send', id: 's1', addr: a.addr, key: a.key, to: 'beta', kind: 'say', body: 'fyi' },
      { dir },
    );
    expect((await runHook(dir, ['--on-stop'])).stdout).toBe('');

    // ask under CI -> silent (and still unread!)
    await meshCall(
      {
        op: 'send',
        id: 's2',
        addr: a.addr,
        key: a.key,
        to: 'beta',
        kind: 'ask',
        body: 'need review',
      },
      { dir },
    );
    expect((await runHook(dir, ['--on-stop'], { CI: 'true' })).stdout).toBe('');
    expect((await runHook(dir, ['--on-stop'], { MONOMIND_HEADLESS: '1' })).stdout).toBe('');

    // ask in interactive session -> outputs block decision JSON
    const wake = await runHook(dir, ['--on-stop']);
    expect(wake.code).toBe(0);
    const parsed = JSON.parse(wake.stdout) as { decision: string; reason: string };
    expect(parsed.decision).toBe('block');
    expect(parsed.reason).toContain('need review');
    expect(parsed.reason).toContain('from="alpha" kind="ask"');

    // Second call with no new asks -> silent
    expect((await runHook(dir, ['--on-stop'])).stdout).toBe('');

    // Original `say` message still delivered on next normal UserPromptSubmit!
    const normal = await runHook(dir);
    expect(normal.stdout).toContain('fyi');
  });
});
