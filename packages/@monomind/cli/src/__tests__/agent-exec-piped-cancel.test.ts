/**
 * `agent exec --stdin-cancel` hears a `cancel` frame on piped stdin without
 * `--tools stdio`; without the flag stdin is not read (doc/agent-exec-protocol.md §4.3). Real CLI process (bin/cli.js, so
 * the package must be built), a fake codex CLI and a temp HOME. EOF is not a
 * cancel, and a stdin that is not a pipe is never read even with the flag.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'cli.js');
const FRAME = `${JSON.stringify({ v: 1, type: 'cancel' })}\n`;

let dir: string;
let env: NodeJS.ProcessEnv;
const children: ChildProcess[] = [];

/** A codex that answers after `$FAKE_CODEX_SECONDS`, echoing nothing it read. */
const FAKE_CODEX = `#!/bin/sh
sleep "\${FAKE_CODEX_SECONDS:-1}"
echo '{"type":"thread.started","thread_id":"th_fake"}'
echo '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"pong"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1}}'
`;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'mm-piped-cancel-'));
  const codex = join(dir, 'codex');
  writeFileSync(codex, FAKE_CODEX);
  chmodSync(codex, 0o755);
  env = {
    PATH: process.env.PATH,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, 'config'),
    XDG_DATA_HOME: join(dir, 'data'),
    XDG_STATE_HOME: join(dir, 'state'),
    XDG_CACHE_HOME: join(dir, 'cache'),
    TMPDIR: process.env.TMPDIR,
    CODEX_CLI_BIN: codex,
    VITEST: 'true', // keeps the turn off the agent mesh
  };
});

afterEach(() => {
  for (const c of children.splice(0)) if (c.exitCode === null) c.kill('SIGKILL');
});

const BARE = [CLI, 'agent', 'exec', '--runtime', 'codex'];
const ARGS = [...BARE, '--stdin-cancel'];

interface Turn {
  child: ChildProcess;
  events: Array<Record<string, unknown>>;
  started: Promise<void>;
  exit: Promise<number | null>;
}

function collect(child: ChildProcess): Turn {
  children.push(child);
  const events: Turn['events'] = [];
  let buffer = '';
  let onStart = (): void => {};
  const started = new Promise<void>((r) => {
    onStart = r;
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines.filter((l) => l.startsWith('{'))) {
      events.push(JSON.parse(line));
      if (events.at(-1)?.type === 'start') onStart();
    }
  });
  const exit = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
  return { child, events, started, exit };
}

function turn(seconds: number, extra: string[] = []): Turn {
  return collect(
    spawn(process.execPath, [...ARGS, '--prompt', 'ping', ...extra], {
      env: { ...env, FAKE_CODEX_SECONDS: String(seconds) },
      cwd: dir,
    }),
  );
}

/** The CLI under `sh`, for the stdin shapes spawn() cannot make. */
function shell(script: string, extra: string[], args = ARGS): Turn {
  return collect(
    spawn('sh', ['-c', script, 'sh', process.execPath, ...args, ...extra], {
      env: { ...env, FAKE_CODEX_SECONDS: '1' },
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
}

const resultOf = (t: Turn) => t.events.find((e) => e.type === 'result');

// reason: the fake codex and the stdin shapes need a POSIX shell
describe.skipIf(process.platform === 'win32')('agent exec: cancel on piped stdin', () => {
  it.each([[[]], [['--tools', 'none']]])(
    'ends the turn on a cancel frame (flags %j)',
    async (flags) => {
      const t = turn(30, flags);
      await t.started;
      const sent = Date.now();
      t.child.stdin?.write(FRAME);
      expect(await t.exit).toBe(130);
      expect(Date.now() - sent).toBeLessThan(10_000);
      expect(t.events.map((e) => e.type).slice(-2)).toEqual(['error', 'done']);
      expect(t.events.at(-2)).toMatchObject({ code: 'cancelled', fatal: false });
    },
    25_000,
  );

  it('leaves every line of a piped while-read loop to the loop without the flag', async () => {
    const t = shell(
      `printf 'line1\\nline2\\nline3\\n' | while IFS= read -r l; do "$@" --prompt "$l" >/dev/null || exit 1; echo "{\\"ran\\":\\"$l\\"}"; done`,
      [],
      BARE,
    );
    expect(await t.exit).toBe(0);
    expect(t.events.map((e) => e.ran)).toEqual(['line1', 'line2', 'line3']);
  }, 25_000);

  it('does not read a cancel frame without the flag', async () => {
    const t = collect(
      spawn(process.execPath, [...BARE, '--prompt', 'ping'], {
        env: { ...env, FAKE_CODEX_SECONDS: '2' },
        cwd: dir,
      }),
    );
    await t.started;
    t.child.stdin?.write(FRAME);
    expect(await t.exit).toBe(0);
    expect(resultOf(t)).toMatchObject({ text: 'pong' });
  });

  it('does not take EOF for a cancel', async () => {
    const t = turn(1);
    t.child.stdin?.end();
    expect(await t.exit).toBe(0);
    expect(resultOf(t)).toMatchObject({ is_error: false, text: 'pong' });
  });

  it('exits by itself while the caller keeps stdin open', async () => {
    const t = turn(1);
    expect(await t.exit).toBe(0);
    expect(resultOf(t)).toMatchObject({ text: 'pong' });
  });

  it('adds no event for other piped input', async () => {
    const t = turn(1);
    t.child.stdin?.end('not a frame\n{"type":"tool_result","id":"tc_9"}\n');
    expect(await t.exit).toBe(0);
    expect(t.events.filter((e) => e.type === 'error')).toEqual([]);
  });

  it('still reads a prompt piped through --prompt-file /dev/stdin', async () => {
    const t = shell('printf ping | "$@"', ['--prompt-file', '/dev/stdin']);
    expect(await t.exit).toBe(0);
    expect(resultOf(t)).toMatchObject({ text: 'pong' });
  });

  it('leaves a redirected file for the rest of the script', async () => {
    const input = join(dir, 'input.txt');
    const rest = join(dir, 'rest.txt');
    writeFileSync(input, FRAME);
    const t = shell(`{ "$@"; code=$?; cat > '${rest}'; exit $code; } < '${input}'`, [
      '--prompt',
      'ping',
    ]);
    expect(await t.exit).toBe(0);
    expect(readFileSync(rest, 'utf8')).toBe(FRAME);
  });

  it('runs with stdin closed', async () => {
    const t = shell('"$@" <&-', ['--prompt', 'ping']);
    expect(await t.exit).toBe(0);
    expect(resultOf(t)).toMatchObject({ text: 'pong' });
  });
});
