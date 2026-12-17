/** `agent serve`: warm CLI reuse never crosses a key, a session or a failed turn. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunArgs, AgentRunner } from '../orgrt/agent-runner-types.js';
import { runAgentServe } from '../orgrt/agent-serve.js';
import { transcriptStamp, WarmPool, type WarmPoolOptions } from '../orgrt/agent-serve-warm.js';

type Ev = Record<string, any>;

/** Stands in for the Claude runner: one `run` is one CLI process. The prompt
 *  says how the turn behaves. */
function fakeClaude() {
  const starts: AgentRunArgs[] = [];
  const ended: number[] = [];
  const runner: AgentRunner = {
    async *run(args) {
      const process = starts.push(args);
      const session_id = args.resume ?? `s${process}`;
      let turn = 0;
      try {
        for await (const m of args.prompt as AsyncIterable<any>) {
          turn++;
          const prompt = String(m.message.content);
          if (prompt === 'crash') throw new Error('boom');
          if (prompt === 'hang') {
            await new Promise((r) => args.signal?.addEventListener('abort', r));
            throw new Error('aborted');
          }
          let text = `process ${process} turn ${turn}: ${prompt}`;
          if (prompt === 'bg')
            yield { type: 'tool_use', session_id, input: { run_in_background: true } };
          if (prompt === 'tool') text = (await args.tools[0].handler({})).text;
          yield { type: 'assistant', session_id, text };
          yield {
            type: 'result',
            session_id,
            subtype: prompt === 'fail' ? 'error_during_execution' : 'success',
            input_tokens: 10,
            output_tokens: 2,
            cost_usd: turn * 0.5,
          };
          if (prompt === 'stray') yield { type: 'assistant', session_id, text: 'LATE' };
        }
      } finally {
        ended.push(process);
      }
    },
  };
  return { runner, starts, ended };
}

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

function serve(pool: Partial<WarmPoolOptions> = {}, maxConcurrent = 8) {
  const claude = fakeClaude();
  const stamps = new Map<string, string>();
  const input = new PassThrough();
  const events: Ev[] = [];
  const waiting = new Set<() => void>();
  const stop = new AbortController();
  const finished = runAgentServe({
    input,
    version: '0.0.0',
    pool: new WarmPool({
      max: 4,
      idleMs: 60_000,
      stamp: (id) => stamps.get(id) ?? 'unchanged',
      ...pool,
    }),
    maxConcurrent,
    signal: stop.signal,
    runner: async () => claude.runner,
    write: (e) => {
      events.push(e as Ev);
      for (const check of [...waiting]) check();
    },
  });
  open.push(async () => {
    input.end();
    await finished;
  });
  const until = (match: (e: Ev) => boolean): Promise<Ev> =>
    new Promise((resolve) => {
      const check = () => {
        const found = events.find(match);
        if (!found) return;
        waiting.delete(check);
        resolve(found);
      };
      waiting.add(check);
      check();
    });
  const send = (frame: Ev | string) =>
    input.write(`${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n`);
  let n = 0;
  const cwd = tmpdir();
  const turn = async (prompt: string, extra: Ev = {}, flags: string[] = []) => {
    const id = `t${++n}`;
    send({
      type: 'turn',
      turn: id,
      prompt,
      conversation: 'c',
      profile: 'p',
      ...extra,
      args: ['--runtime', 'claude', '--cwd', extra.cwd ?? cwd, ...flags],
    });
    await until((e) => e.turn === id && e.type === 'done');
    const own = events.filter((e) => e.turn === id);
    const of = (type: string) => own.find((e) => e.type === type);
    return {
      id,
      events: own,
      text: of('result')?.text as string,
      cost: of('result')?.cost_usd as number,
      session: of('session')?.session_id as string,
      exit: of('done')?.exit_code as number,
      error: of('error'),
    };
  };
  return { ...claude, stamps, input, events, send, turn, until, finished, stop, cwd };
}

describe('agent serve: warm reuse', () => {
  it('keeps the process for --resume of its session, and reports this turn only', async () => {
    const s = serve();
    const a = await s.turn('one');
    const b = await s.turn('two', {}, ['--resume', a.session]);
    const c = await s.turn('three', {}, [
      '--resume',
      a.session,
      '--timeout',
      '5m',
      '--budget-usd',
      '9',
    ]);
    expect(s.starts).toHaveLength(1);
    expect([b.text, c.text]).toEqual(['process 1 turn 2: two', 'process 1 turn 3: three']);
    expect([a.cost, b.cost, c.cost]).toEqual([0.5, 0.5, 0.5]);
    expect(b.events.map((e) => e.type)).toEqual(a.events.map((e) => e.type));
  });

  const file = (name: string, content: string) => {
    const path = join(mkdtempSync(join(tmpdir(), 'serve-')), name);
    writeFileSync(path, content);
    return path;
  };
  const tools = (schema: string) => [
    '--tools',
    'stdio',
    '--tools-file',
    file('tools.json', `[{"name":"t","description":"d","schema":${schema}}]`),
  ];
  const cases: Array<[string, Ev, string[]]> = [
    ['profile', { profile: 'other' }, []],
    ['conversation', { conversation: 'other' }, []],
    ['env', { env: { TOKEN: 'b' } }, []],
    ['cwd', { cwd: mkdtempSync(join(tmpdir(), 'serve-cwd-')) }, []],
    ['model', {}, ['--model', 'claude-sonnet-5-5']],
    ['effort', {}, ['--effort', 'high']],
    ['system prompt', {}, ['--system-file', file('system.md', 'be brief')]],
    ['access', {}, ['--access', 'full']],
    ['read access', {}, ['--access', 'read']],
    ['settings', {}, ['--settings', 'project']],
    ['sandbox', {}, ['--sandbox', 'read-only']],
    ['allow-bash-prefix', {}, ['--allow-bash-prefix', 'git']],
    ['max-turns', {}, ['--max-turns', '3']],
    ['tools', {}, ['--tools', 'stdio', '--tool-names', 't']],
    ['tool schema', {}, tools('{"type":"object","properties":{"a":{"type":"string"}}}')],
  ];
  it.each(cases)('starts a new process when %s differs', async (_name, extra, flags) => {
    const s = serve();
    const a = await s.turn('one', { env: { TOKEN: 'a' } });
    const b = await s.turn('two', { env: { TOKEN: 'a' }, ...extra }, [
      '--resume',
      a.session,
      ...flags,
    ]);
    expect(b.exit).toBe(0);
    expect(s.starts).toHaveLength(2);
  });

  it('starts a new process without --resume, or with another session id', async () => {
    const s = serve();
    await s.turn('one');
    await s.turn('two');
    await s.turn('three', {}, ['--resume', 'someone-else']);
    expect(s.starts).toHaveLength(3);
  });

  it('starts a new process once the session transcript moved on', async () => {
    const s = serve();
    const a = await s.turn('one');
    s.stamps.set(a.session, 'written by another process');
    await s.turn('two', {}, ['--resume', a.session]);
    expect(s.starts).toHaveLength(2);
    expect(s.ended).toContain(1);
  });

  it('keeps nothing without a conversation, a transcript or --max-warm', async () => {
    for (const [pool, extra] of [
      [{}, { conversation: undefined }],
      [{ stamp: () => undefined }, {}],
      [{ max: 0 }, {}],
    ] as const) {
      const s = serve(pool);
      const a = await s.turn('one', extra);
      await s.turn('two', extra, ['--resume', a.session]);
      expect(s.starts).toHaveLength(2);
    }
  });

  it('bounds the idle processes and ends them after the idle timeout', async () => {
    const s = serve({ max: 1 });
    await s.turn('one', { conversation: 'a' });
    await s.turn('two', { conversation: 'b' });
    await vi.waitFor(() => expect(s.ended).toEqual([1]));
    const t = serve({ idleMs: 20 });
    await t.turn('one');
    await vi.waitFor(() => expect(t.ended).toEqual([1]));
  });

  it('drops the named conversation on close', async () => {
    const s = serve();
    const a = await s.turn('one', { conversation: 'a' });
    const b = await s.turn('two', { conversation: 'b' });
    s.send({ type: 'close', conversation: 'a' });
    await s.turn('three', { conversation: 'a' }, ['--resume', a.session]);
    await s.turn('four', { conversation: 'b' }, ['--resume', b.session]);
    expect(s.starts).toHaveLength(3);
  });
});

describe('agent serve: isolation between turns', () => {
  it.each(['crash', 'fail'])('never reuses a process after a turn that ends in %s', async (bad) => {
    const s = serve();
    const a = await s.turn('one');
    const b = await s.turn(bad, {}, ['--resume', a.session]);
    const c = await s.turn('three', {}, ['--resume', a.session]);
    expect(b.exit).toBe(1);
    expect(c.text).toBe('process 2 turn 1: three');
  });

  it('cancels one turn without touching another, and drops its process', async () => {
    const s = serve();
    const a = await s.turn('one');
    const hung = s.turn('hang', {}, ['--resume', a.session]);
    const other = s.turn('other', { conversation: 'd' });
    s.send({ type: 'cancel', turn: 't2' });
    expect((await hung).exit).toBe(130);
    expect((await other).text).toContain('other');
    await vi.waitFor(() => expect(s.ended).toContain(1));
    const next = await s.turn('next', {}, ['--resume', a.session]);
    expect(next.text).toBe('process 3 turn 1: next');
  });

  it('never gives a late message to the next turn', async () => {
    const s = serve();
    const a = await s.turn('stray');
    await vi.waitFor(() => expect(s.ended).toContain(1));
    const b = await s.turn('two', {}, ['--resume', a.session]);
    expect(JSON.stringify([a.events, b.events])).not.toContain('LATE');
    expect(b.text).toBe('process 2 turn 1: two');
  });

  it('gives a second turn of a busy conversation its own process', async () => {
    const s = serve();
    const a = await s.turn('one');
    const first = s.turn('hang', {}, ['--resume', a.session]);
    const second = await s.turn('two', {}, ['--resume', a.session]);
    expect(second.text).toBe('process 2 turn 1: two');
    s.send({ type: 'cancel', turn: 't2' });
    await first;
  });

  it('asks the caller of the running turn for its tools', async () => {
    const s = serve();
    const flags = ['--tools', 'stdio', '--tool-names', 'whoami'];
    let session = '';
    for (const [id, authority] of [
      ['t1', 'first'],
      ['t2', 'second'],
    ]) {
      const done = s.turn('tool', {}, [...flags, ...(session ? ['--resume', session] : [])]);
      const call = await s.until((e) => e.turn === id && e.type === 'tool_call');
      s.send({ type: 'tool_result', turn: id, id: call.id, ok: true, result: { text: authority } });
      const t = await done;
      expect(t.text).toBe(authority);
      session = t.session;
    }
    expect(s.starts).toHaveLength(1);
    // Between turns the kept process has nobody to ask.
    expect((await s.starts[0].tools[0].handler({})).text).toContain('ERROR');
    expect(await s.starts[0].canUseTool?.('mcp__org__whoami', {})).toMatchObject({
      behavior: 'deny',
    });
  });

  it('cancels what runs and ends every process when stdin closes', async () => {
    const s = serve();
    await s.turn('one', { conversation: 'idle' });
    const hung = s.turn('hang');
    await vi.waitFor(() => expect(s.starts).toHaveLength(2));
    s.input.end();
    await s.finished;
    expect((await hung).exit).toBe(130);
    expect([...s.ended].sort()).toEqual([1, 2]);
  });
});

describe('agent serve: frames', () => {
  it('refuses bad turns with error then done, without echoing values', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const s = serve({}, 1);
    s.send('not json SECRET');
    s.send({ type: 'turn', turn: 'a', args: ['--env', 'SECRET'] });
    s.send({ type: 'turn', turn: 'b', args: ['--claude-path', 'bundled', '--cwd', s.cwd] });
    s.send({ type: 'turn', turn: 'c', args: ['--runtime', 'claude'], prompt: 'x' });
    s.send({ type: 'turn', turn: 'd', args: ['--cwd', s.cwd], prompt: 'x' });
    s.send({ type: 'turn', turn: 'e', args: ['--cwd', s.cwd], env: { A: 1 } });
    await s.until((e) => e.turn === 'e' && e.type === 'done');
    await s.until((e) => e.turn === 'd' && e.type === 'done');
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      expect(s.events.filter((e) => e.turn === id).map((e) => e.type)).toEqual(['error', 'done']);
    }
    const ok = s.turn('fine', { env: { TOKEN: 'SECRET' } });
    await ok;
    expect(JSON.stringify(s.events) + stderr.mock.calls.join()).not.toContain('SECRET');
    stderr.mockRestore();
  });

  it('rejects a turn past --max-concurrent', async () => {
    const s = serve({}, 1);
    const hung = s.turn('hang');
    expect((await s.turn('two')).error?.code).toBe('busy');
    s.send({ type: 'cancel', turn: 't1' });
    await hung;
  });
});

describe('agent serve: background work and shutdown', () => {
  it('does not cut a conversation turn with background work off after 5 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const s = serve();
      await s.turn('bg');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(s.starts[0].signal?.aborted).toBe(false);
      s.input.end();
      await vi.advanceTimersByTimeAsync(10_000);
      await s.finished;
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not signal the CLI (and its earlier jobs) after an unkept finished turn', async () => {
    const s = serve();
    const a = await s.turn('one');
    await s.turn('fail', {}, ['--resume', a.session]);
    await vi.waitFor(() => expect(s.ended).toContain(1));
    expect(s.starts[0].signal?.aborted).toBe(false);
  });

  it('answers frames with an error and starts no turn once shutting down', async () => {
    const s = serve();
    s.stop.abort();
    await s.finished;
    s.send({
      type: 'turn',
      turn: 'late',
      prompt: 'x',
      args: ['--runtime', 'claude', '--cwd', s.cwd],
    });
    s.send({ type: 'cancel', turn: 'late' });
    await s.until((e) => e.turn === 'late' && e.type === 'done');
    const late = s.events.filter((e) => e.turn === 'late');
    expect(late.map((e) => e.type)).toEqual(['error', 'done', 'error']);
    expect(late[0].code).toBe('shutting-down');
    expect(s.starts).toHaveLength(0);
  });

  it('sends an error frame and ends non-zero on an oversized frame', async () => {
    const s = serve();
    s.input.write('x'.repeat(10 * 1024 * 1024 + 1));
    expect(await s.finished).toBe(1);
    expect(s.events.find((e) => e.type === 'error')).toMatchObject({
      code: 'frame-too-large',
      fatal: true,
    });
  });
});

describe('transcriptStamp', () => {
  it('changes when the transcript grows and is undefined without one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'serve-config-'));
    const env = { CLAUDE_CONFIG_DIR: dir };
    expect(transcriptStamp('abc', env)).toBeUndefined();
    expect(transcriptStamp('../abc', env)).toBeUndefined();
    mkdirSync(join(dir, 'projects', 'p'), { recursive: true });
    const path = join(dir, 'projects', 'p', 'abc.jsonl');
    writeFileSync(path, 'a\n');
    const before = transcriptStamp('abc', env);
    writeFileSync(path, 'a\nb\n');
    expect(transcriptStamp('abc', env)).not.toBe(before);
    rmSync(dir, { recursive: true });
  });
});
