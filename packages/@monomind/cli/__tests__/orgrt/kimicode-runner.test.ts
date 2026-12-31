/**
 * Unit tests for the Kimi Code stream-json parser (kimicode-runner).
 *
 * These fixtures are the REAL event shapes captured from `kimi -p
 * --output-format stream-json` on kimi 0.29.2 (see the runner's header
 * comments). If a future kimi CLI changes the wire format, these tests fail
 * in CI instead of silently starving org agents at runtime.
 */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';
import { KimiCodeAgentRunner, parseStreamJsonLine, parseStreamJsonLines } from '../../src/orgrt/kimicode-runner.js';
import type { AgentMessage, AgentRunArgs } from '../../src/orgrt/agent-runner.js';

// Storage policy is covered by runner-inputs-599.test.ts; these runner unit
// fixtures deliberately use the test worker's isolated temporary HOME.
vi.mock('../../src/orgrt/runner-inputs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/orgrt/runner-inputs.js')>();
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  return { ...actual, createRunnerInputDir: (runner: string) => fs.mkdtempSync(path.join(os.tmpdir(), `runner-fixture-${runner}-`)) };
});

// Captured verbatim from kimi 0.29.2: `kimi -p "Say the word OK and nothing
// else" --output-format stream-json`
const REAL_TURN = [
  '{"role":"assistant","content":"OK"}',
  '{"role":"meta","type":"session.resume_hint","session_id":"session_8168324e-d371-456e-b8a3-5457f710c941","command":"kimi -r session_8168324e-d371-456e-b8a3-5457f710c941","content":"To resume this session: kimi -r session_8168324e-d371-456e-b8a3-5457f710c941"}',
];

describe('parseStreamJsonLines', () => {
  it('parses the real 0.29.2 reply + resume_hint turn', () => {
    const r = parseStreamJsonLines(REAL_TURN);
    expect(r.texts).toEqual(['OK']);
    expect(r.sessionId).toBe('session_8168324e-d371-456e-b8a3-5457f710c941');
  });

  it('parses block-form assistant content', () => {
    const r = parseStreamJsonLines([
      '{"role":"assistant","content":[{"type":"text","text":"hello"},{"type":"text","text":"world"}]}',
    ]);
    expect(r.texts).toEqual(['hello\nworld']);
  });

  it('ignores tool-progress events', () => {
    const r = parseStreamJsonLines([
      '{"role":"tool","content":"Bash(ls)"}',
      '{"role":"assistant","content":"done"}',
    ]);
    expect(r.texts).toEqual(['done']);
  });

  it('ignores non-JSON lines and blank lines', () => {
    const r = parseStreamJsonLines(['', 'resuming session…', 'not json', '{"role":"assistant","content":"x"}']);
    expect(r.texts).toEqual(['x']);
  });

  it('tolerates malformed JSON lines', () => {
    const r = parseStreamJsonLines(['{"role":"assistant","content":"ok"', '{"role":"assistant","content":"good"}']);
    expect(r.texts).toEqual(['good']);
  });

  it('captures session id from camelCase variants too', () => {
    const r = parseStreamJsonLines(['{"role":"meta","sessionId":"abc"}']);
    expect(r.sessionId).toBe('abc');
  });

  it('returns no session id when no event carries one', () => {
    const r = parseStreamJsonLines(['{"role":"assistant","content":"x"}']);
    expect(r.sessionId).toBeUndefined();
  });

  it('strips tool_call fences from yielded text but keeps raw text', () => {
    const fence = '```tool_call\n{"name":"org_send","arguments":{"to":"boss","subject":"s","message":"m"}}\n```';
    const r = parseStreamJsonLines([
      JSON.stringify({ role: 'assistant', content: `Sending now.\n${fence}` }),
    ]);
    expect(r.texts).toEqual(['Sending now.']);
    expect(r.rawTexts[0]).toContain('tool_call');
  });

  it('drops assistant messages whose entire content is a tool_call fence', () => {
    const fence = '```tool_call\n{"name":"org_send","arguments":{}}\n```';
    const r = parseStreamJsonLines([JSON.stringify({ role: 'assistant', content: fence })]);
    expect(r.texts).toEqual([]);
    expect(r.rawTexts).toHaveLength(1);
  });
});

describe('parseStreamJsonLine', () => {
  it('parses an assistant text event incrementally', () => {
    const ev = parseStreamJsonLine('{"role":"assistant","content":"hello"}');
    expect(ev).toEqual({ kind: 'assistant', rawText: 'hello', text: 'hello', sessionId: undefined });
  });

  it('parses block-form assistant content', () => {
    const ev = parseStreamJsonLine('{"role":"assistant","content":[{"type":"text","text":"a"},{"type":"text","text":"b"}]}');
    expect(ev?.kind).toBe('assistant');
    expect(ev?.text).toBe('a\nb');
    expect(ev?.rawText).toBe('a\nb');
  });

  it('strips tool_call fences from text but keeps rawText', () => {
    const fence = '```tool_call\n{"name":"org_send","arguments":{}}\n```';
    const ev = parseStreamJsonLine(JSON.stringify({ role: 'assistant', content: `Sending now.\n${fence}` }));
    expect(ev?.kind).toBe('assistant');
    expect(ev?.text).toBe('Sending now.');
    expect(ev?.rawText).toContain('tool_call');
  });

  it('returns undefined text (but keeps rawText) for fence-only messages', () => {
    const fence = '```tool_call\n{"name":"org_send","arguments":{}}\n```';
    const ev = parseStreamJsonLine(JSON.stringify({ role: 'assistant', content: fence }));
    expect(ev?.kind).toBe('assistant');
    expect(ev?.text).toBeUndefined();
    expect(ev?.rawText).toContain('tool_call');
  });

  it('parses tool progress events into liveness events', () => {
    const ev = parseStreamJsonLine('{"role":"tool","content":"Bash(ls)"}');
    expect(ev).toEqual({ kind: 'tool', toolName: 'Bash(ls)', sessionId: undefined });
  });

  it('falls back to name/tool_name fields for tool labels', () => {
    expect(parseStreamJsonLine('{"role":"tool","name":"WebSearch"}')?.toolName).toBe('WebSearch');
    expect(parseStreamJsonLine('{"role":"tool","tool_name":"Grep"}')?.toolName).toBe('Grep');
    expect(parseStreamJsonLine('{"role":"tool"}')?.toolName).toBe('tool activity');
  });

  it('captures session_id from any event kind', () => {
    expect(parseStreamJsonLine('{"role":"tool","content":"Bash(ls)","session_id":"s1"')?.sessionId).toBeUndefined(); // malformed → null
    expect(parseStreamJsonLine('{"role":"tool","content":"Bash(ls)","session_id":"s1"}')?.sessionId).toBe('s1');
    expect(parseStreamJsonLine('{"role":"assistant","content":"x","session_id":"s2"}')?.sessionId).toBe('s2');
  });

  it('returns a meta event for session-id-only events (resume_hint)', () => {
    const ev = parseStreamJsonLine('{"role":"meta","type":"session.resume_hint","session_id":"session_abc"}');
    expect(ev).toEqual({ kind: 'meta', sessionId: 'session_abc' });
  });

  it('returns null for blank, non-JSON, malformed, and content-free lines', () => {
    expect(parseStreamJsonLine('')).toBeNull();
    expect(parseStreamJsonLine('resuming session…')).toBeNull();
    expect(parseStreamJsonLine('{"role":"assistant","content":"ok"')).toBeNull();
    expect(parseStreamJsonLine('{"role":"meta","type":"session.resume_hint"}')).toBeNull();
  });
});

/**
 * Runner-level streaming tests, driven by a fake `kimi` binary (a node
 * script) that emits stream-json lines WITH DELAYS, so we can prove the
 * runner yields messages while the subprocess is still running — the exact
 * property the 4-minute silent-session watchdog depends on.
 */

/** Write an executable fake-kimi script into a temp dir and return its path
 *  plus the invocation log file the script appends each invocation to. Each
 *  log line is `{ argv, prompt }` — the prompt is read from stdin, which is
 *  how the runner passes it (print mode reads stdin when no -p is given). */
function makeFakeKimi(body: string): { bin: string; logFile: string; tmpDir: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monomind-fake-kimi-'));
  const logFile = path.join(tmpDir, 'argv.log');
  const bin = path.join(tmpDir, 'fake-kimi.cjs');
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${FAKE_KIMI_PRELUDE}${body}`);
  fs.chmodSync(bin, 0o755);
  return { bin, logFile, tmpDir };
}

// Shared prelude: answer `--help` (modern `-p --stdin` by default, legacy
// `--print` when FAKE_KIMI_LEGACY_PRINT is set, `-p <text>` without `--stdin`
// when FAKE_KIMI_PROMPT_ARG is set, or exit 1 when FAKE_KIMI_HELP_FAIL is set),
// otherwise read the prompt from stdin (or `-p <val>` in prompt-arg mode) and
// log `{ argv, prompt }` for the invocation.
const FAKE_KIMI_PRELUDE = `
const argv = process.argv.slice(2);
if (argv.includes('--help')) {
  if (process.env.FAKE_KIMI_HELP_FAIL) {
    process.exit(1);
  } else if (process.env.FAKE_KIMI_LEGACY_PRINT) {
    console.log('Usage: kimi [OPTIONS]\\n  --print  Run in print mode\\n  --output-format TEXT');
  } else if (process.env.FAKE_KIMI_PROMPT_ARG) {
    console.log('Usage: kimi [OPTIONS]\\n  -p, --prompt <text>  Non-interactive prompt\\n  --output-format <fmt>');
  } else {
    console.log('Usage: kimi [OPTIONS]\\n  -p, --prompt [text]  Non-interactive prompt\\n  --stdin  Read prompt from stdin\\n  --output-format <fmt>');
  }
  process.exit(0);
}
const stdinText = require('fs').readFileSync(0, 'utf8');
const pIdx = argv.indexOf('-p');
const prompt = process.env.FAKE_KIMI_PROMPT_ARG && pIdx !== -1 ? argv[pIdx + 1] : stdinText;
require('fs').appendFileSync(process.env.FAKE_KIMI_LOG, JSON.stringify({ argv, prompt, stdinText }) + '\\n');
`;

/** Parse the fake binary's invocation log. */
function readInvocations(logFile: string): Array<{ argv: string[]; prompt: string }> {
  return fs.readFileSync(logFile, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
}

// Fake turn: first stdout line is delayed (model "thinking"), then a tool
// progress event, then a long tail before the final assistant line + exit —
// total runtime ~900ms, so buffered-until-exit delivery is measurably late.
const FAKE_KIMI_SCRIPT = `
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  await sleep(200);
  console.log(JSON.stringify({ role: 'assistant', content: 'working on it' }));
  await sleep(200);
  console.log(JSON.stringify({ role: 'tool', content: 'Bash(ls)' }));
  await sleep(400);
  console.log(JSON.stringify({ role: 'assistant', content: 'all done' }));
  console.log(JSON.stringify({ role: 'meta', type: 'session.resume_hint', session_id: 'session_fake_1' }));
})();
`;

// Emits a tool_call fence on the first prompt, a plain reply when the prompt
// carries tool results (the fence-protocol feedback loop).
const FAKE_KIMI_FENCE_SCRIPT = `
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  await sleep(50);
  if (prompt.includes('tool_result')) {
    console.log(JSON.stringify({ role: 'assistant', content: 'final answer' }));
  } else {
    console.log(JSON.stringify({ role: 'assistant', content: 'Sending now.\\n\`\`\`tool_call\\n{"name":"org_echo","arguments":{"text":"hi"}}\\n\`\`\`' }));
  }
  console.log(JSON.stringify({ role: 'meta', type: 'session.resume_hint', session_id: 'session_fake_fence' }));
})();
`;

// Emits NOTHING on stdout except the final reply; the session id only ever
// appears on stderr (kimi 0.33+ behaviour).
const FAKE_KIMI_STDERR_SID_SCRIPT = `
(async () => {
  console.error(JSON.stringify({ role: 'meta', type: 'session.resume_hint', session_id: 'session_from_stderr' }));
  console.log(JSON.stringify({ role: 'assistant', content: 'quiet turn' }));
})();
`;

function makeRunArgs(bin: string, tmpDir: string, overrides?: Partial<AgentRunArgs>): AgentRunArgs {
  return {
    tools: [],
    prompt: (async function* () { yield 'do work'; })(),
    systemPrompt: 'test role',
    cwd: tmpDir,
    env: {
      // Keep usage accounting away from the real ~/.kimi-code and pass the
      // argv-log location to the fake binary.
      KIMI_CODE_HOME: path.join(tmpDir, 'kimi-home'),
      FAKE_KIMI_LOG: path.join(tmpDir, 'argv.log'),
    },
    maxTurns: 5,
    ...overrides,
  };
}

async function collect(runner: KimiCodeAgentRunner, args: AgentRunArgs): Promise<{ messages: AgentMessage[]; times: number[] }> {
  const messages: AgentMessage[] = [];
  const times: number[] = [];
  for await (const m of runner.run(args)) {
    messages.push(m);
    times.push(Date.now());
  }
  return { messages, times };
}

describe('KimiCodeAgentRunner streaming', () => {
  it('yields a liveness message immediately, then streams messages DURING the turn (not after exit)', async () => {
    const { bin, tmpDir } = makeFakeKimi(FAKE_KIMI_SCRIPT);
    try {
      const start = Date.now();
      const { messages, times } = await collect(new KimiCodeAgentRunner(bin), makeRunArgs(bin, tmpDir));
      const end = Date.now();

      // First message must be the spawn-time liveness yield — this is what
      // deterministically wins session.ts's first-pull watchdog race.
      expect(messages[0]).toEqual({ type: 'tool_use', session_id: undefined });
      expect(times[0] - start).toBeLessThan(300);

      const types = messages.map((m) => m.type);
      expect(types).toContain('assistant');
      // A tool progress event with no call id arrives as a (label-free)
      // tool_use liveness message, after the spawn-time one.
      const toolMsgs = messages.filter((m) => m.type === 'tool_use');
      expect(toolMsgs.length).toBeGreaterThanOrEqual(2);

      const texts = messages.filter((m) => m.type === 'assistant').map((m) => m.text);
      expect(texts).toEqual(['working on it', 'all done']);

      // THE regression guard: the first assistant text must arrive well
      // BEFORE the subprocess exits (the fake sleeps 400ms after the tool
      // event before printing the final line). Under the old buffered
      // design every message arrived at process exit.
      const firstAssistantIdx = messages.findIndex((m) => m.type === 'assistant');
      expect(end - times[firstAssistantIdx]).toBeGreaterThanOrEqual(350);

      // Session id captured from the stdout resume_hint reaches messages
      // emitted after it — and the synthesized result carries it.
      const result = messages.find((m) => m.type === 'result');
      expect(result?.subtype).toBe('success');
      expect(result?.session_id).toBe('session_fake_1');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15000);

  it('fence protocol: executes tool_call fences and feeds results back into the SAME session', async () => {
    const { bin, logFile, tmpDir } = makeFakeKimi(FAKE_KIMI_FENCE_SCRIPT);
    try {
      const handled: string[] = [];
      const args = makeRunArgs(bin, tmpDir, {
        tools: [{
          name: 'org_echo',
          description: 'echo text back',
          schema: { text: z.string() },
          handler: async (a) => { handled.push(String(a.text)); return { text: `echo:${a.text}` }; },
        }],
      });
      const { messages } = await collect(new KimiCodeAgentRunner(bin), args);

      // The OrgToolDef handler ran in-process with the fence's arguments…
      expect(handled).toEqual(['hi']);
      // …and the model's post-result reply was yielded.
      const texts = messages.filter((m) => m.type === 'assistant').map((m) => m.text);
      expect(texts).toContain('Sending now.'); // fence stripped from prose
      expect(texts).toContain('final answer');
      expect(texts.every((t) => !t?.includes('tool_call'))).toBe(true);

      // Two CLI invocations: first with --agent-file (fresh session), second
      // with --session <id> (resume) and the tool_result fence as the prompt
      // (over stdin, in print mode — never as a `-p` argv element).
      const invocations = readInvocations(logFile);
      expect(invocations).toHaveLength(2);
      expect(invocations[0].argv).toContain('--agent-file');
      expect(invocations[0].argv).not.toContain('--session');
      expect(invocations[1].argv).toContain('--session');
      expect(invocations[1].argv[invocations[1].argv.indexOf('--session') + 1]).toBe('session_fake_fence');
      expect(invocations[1].argv.slice(0, 4)).toEqual(['-p', '--stdin', '--output-format', 'stream-json']);
      expect(invocations[1].argv).not.toContain('--print');
      expect(invocations[1].prompt).toContain('tool_result');
      expect(invocations[1].prompt).toContain('echo:hi');

      // One synthesized result per mailbox prompt, carrying the session id.
      const results = messages.filter((m) => m.type === 'result');
      expect(results).toHaveLength(1);
      expect(results[0].session_id).toBe('session_fake_fence');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15000);

  it('threads canUseTool through to executeToolCall — a deny decision blocks the real handler', async () => {
    const { bin, logFile, tmpDir } = makeFakeKimi(FAKE_KIMI_FENCE_SCRIPT);
    try {
      const handled: string[] = [];
      const canUseToolCalls: Array<{ name: string; input: Record<string, unknown> }> = [];
      const args = makeRunArgs(bin, tmpDir, {
        tools: [{
          name: 'org_echo',
          description: 'echo text back',
          schema: { text: z.string() },
          handler: async (a) => { handled.push(String(a.text)); return { text: `echo:${a.text}` }; },
        }],
        canUseTool: async (name, input) => {
          canUseToolCalls.push({ name, input });
          return { behavior: 'deny', message: 'blocked by policy' };
        },
      });
      await collect(new KimiCodeAgentRunner(bin), args);

      // canUseTool was consulted with the parsed tool call's name + args…
      expect(canUseToolCalls).toEqual([{ name: 'org_echo', input: { text: 'hi' } }]);
      // …and its deny decision short-circuited BEFORE the real handler ran.
      expect(handled).toEqual([]);

      // The denial (not the handler's echo result) is what got fed back as
      // the next prompt.
      const invocations = readInvocations(logFile);
      expect(invocations[1].prompt).toContain('denied by policy');
      expect(invocations[1].prompt).not.toContain('echo:hi');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15000);

  it('captures the session id from stderr when stdout never carries one', async () => {
    const { bin, tmpDir } = makeFakeKimi(FAKE_KIMI_STDERR_SID_SCRIPT);
    try {
      const { messages } = await collect(new KimiCodeAgentRunner(bin), makeRunArgs(bin, tmpDir));
      const result = messages.find((m) => m.type === 'result');
      expect(result?.session_id).toBe('session_from_stderr');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15000);

  // Regression guard for the live bug found 2026-08-25: kimi rejects an
  // --agent-file whose body (everything after the '---' frontmatter) is
  // empty with "Missing prompt body". args.systemPrompt is legitimately ''
  // for bare `agent exec` calls with no --system-file (agent.ask, `chat`
  // without --canvas, `agent test`), and with no tools the tool-protocol
  // suffix is also '' — so without a fallback, the file body was empty.
  it('never writes an --agent-file with an empty body, even with no systemPrompt and no tools', async () => {
    const { bin, tmpDir } = makeFakeKimi(`
      const fs = require('fs');
      const agentFilePath = argv[argv.indexOf('--agent-file') + 1];
      const contents = fs.readFileSync(agentFilePath, 'utf-8');
      const body = contents.replace(/^---[\\s\\S]*?---\\n\\n/, '').trim();
      console.log(JSON.stringify({ role: 'assistant', content: 'body-length:' + body.length }));
    `);
    try {
      const args = makeRunArgs(bin, tmpDir, { systemPrompt: '', tools: [] });
      const { messages } = await collect(new KimiCodeAgentRunner(bin), args);
      const text = messages.find((m) => m.type === 'assistant')?.text ?? '';
      const match = /body-length:(\d+)/.exec(text);
      expect(match).not.toBeNull();
      expect(Number(match?.[1])).toBeGreaterThan(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15000);
});

/**
 * Child-process lifecycle, driven by REAL fake binaries so the OS-level
 * behaviours (E2BIG on a >128 KiB argv element, SIGTERM/SIGKILL delivery)
 * are exercised for real rather than mocked.
 */
describe('KimiCodeAgentRunner subprocess lifecycle', () => {
  it('passes a >128 KiB prompt over stdin (a single argv element that large fails with E2BIG on Linux)', async () => {
    const { bin, logFile, tmpDir } = makeFakeKimi(`
      console.log(JSON.stringify({ role: 'assistant', content: 'prompt-length:' + prompt.length }));
    `);
    try {
      const bigPrompt = 'y'.repeat(200 * 1024);
      const args = makeRunArgs(bin, tmpDir, {
        prompt: (async function* () { yield bigPrompt; })(),
      });
      const { messages } = await collect(new KimiCodeAgentRunner(bin), args);
      const text = messages.find((m) => m.type === 'assistant')?.text ?? '';
      expect(text).toBe(`prompt-length:${bigPrompt.length}`);
      const [inv] = readInvocations(logFile);
      expect(inv.argv.slice(0, 4)).toEqual(['-p', '--stdin', '--output-format', 'stream-json']);
      expect(inv.argv).not.toContain('--print');
      expect(inv.argv.some((a) => a.length > 100_000)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15000);

  it('falls back to --print on legacy kimi binaries whose --help lists --print without --stdin', async () => {
    const { bin, logFile, tmpDir } = makeFakeKimi(`
      console.log(JSON.stringify({ role: 'assistant', content: 'legacy ok' }));
    `);
    try {
      const args = makeRunArgs(bin, tmpDir, {
        env: {
          KIMI_CODE_HOME: path.join(tmpDir, 'kimi-home'),
          FAKE_KIMI_LOG: logFile,
          FAKE_KIMI_LEGACY_PRINT: '1',
        },
      });
      const { messages } = await collect(new KimiCodeAgentRunner(bin), args);
      expect(messages.find((m) => m.type === 'assistant')?.text).toBe('legacy ok');
      const [inv] = readInvocations(logFile);
      expect(inv.argv.slice(0, 3)).toEqual(['--print', '--output-format', 'stream-json']);
      expect(inv.argv).not.toContain('--stdin');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15000);

  it('passes prompt as the value of -p (never --stdin) when --help names neither --stdin nor --print (kimi 0.29..2.10)', async () => {
    const { bin, logFile, tmpDir } = makeFakeKimi(`
      console.log(JSON.stringify({ role: 'assistant', content: 'got:' + prompt }));
    `);
    try {
      const args = makeRunArgs(bin, tmpDir, {
        prompt: (async function* () {
          yield 'real task prompt';
        })(),
        env: {
          KIMI_CODE_HOME: path.join(tmpDir, 'kimi-home'),
          FAKE_KIMI_LOG: logFile,
          FAKE_KIMI_PROMPT_ARG: '1',
        },
      });
      const { messages } = await collect(new KimiCodeAgentRunner(bin), args);
      expect(messages.find((m) => m.type === 'assistant')?.text).toBe('got:real task prompt');
      const [inv] = readInvocations(logFile);
      expect(inv.argv.slice(0, 4)).toEqual(['-p', 'real task prompt', '--output-format', 'stream-json']);
      expect(inv.argv).not.toContain('--stdin');
      expect(inv.argv).not.toContain('--print');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15000);

  it('falls back to --print (origin/main behavior) when --help cannot be read', async () => {
    const { bin, logFile, tmpDir } = makeFakeKimi(`
      console.log(JSON.stringify({ role: 'assistant', content: 'fallback ok' }));
    `);
    try {
      const args = makeRunArgs(bin, tmpDir, {
        env: {
          KIMI_CODE_HOME: path.join(tmpDir, 'kimi-home'),
          FAKE_KIMI_LOG: logFile,
          FAKE_KIMI_HELP_FAIL: '1',
        },
      });
      const { messages } = await collect(new KimiCodeAgentRunner(bin), args);
      expect(messages.find((m) => m.type === 'assistant')?.text).toBe('fallback ok');
      const [inv] = readInvocations(logFile);
      expect(inv.argv.slice(0, 3)).toEqual(['--print', '--output-format', 'stream-json']);
      expect(inv.argv).not.toContain('--stdin');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15000);

  it('full-access abort does not send another SIGTERM in finally when signal already killed the group', async () => {
    const sigFile = path.join(os.tmpdir(), `monomind-kimi-sig-${process.pid}-${Date.now()}`);
    const { bin, tmpDir } = makeFakeKimi(`
      let sigterms = 0;
      process.on('SIGTERM', () => {
        sigterms += 1;
        require('fs').writeFileSync(${JSON.stringify(sigFile)}, String(sigterms));
        // Close stdout so streamTurn reaches finally while this process is still alive.
        process.stdout.end();
      });
      process.on('SIGUSR1', () => process.exit(143));
      console.log(JSON.stringify({ role: 'assistant', content: 'ready' }));
      setTimeout(() => process.exit(143), 10_000);
    `);
    let childPid: number | undefined;
    const killSpy = vi.spyOn(process, 'kill');
    try {
      const abort = new AbortController();
      const runner = new KimiCodeAgentRunner(bin);
      const gen = runner.run(
        makeRunArgs(bin, tmpDir, {
          access: 'full',
          signal: abort.signal,
          onProcessSpawned: (info) => {
            childPid = info.pid;
          },
        }),
      )[Symbol.asyncIterator]();
      await gen.next(); // liveness
      await gen.next(); // 'ready'
      const pending = gen.next();

      // Hook removeEventListener only after detectPromptMode (--help) has
      // finished, so finallyReached resolves on streamTurn's unsubscribeAbort
      // rather than execFile's --help cleanup.
      let onFinally!: () => void;
      const finallyReached = new Promise<void>((res) => {
        onFinally = res;
      });
      const origRemove = abort.signal.removeEventListener.bind(abort.signal);
      abort.signal.removeEventListener = ((...a: Parameters<typeof origRemove>) => {
        origRemove(...a);
        if (a[0] === 'abort' && abort.signal.aborted) onFinally();
      }) as typeof abort.signal.removeEventListener;

      const countSigterms = () =>
        killSpy.mock.calls.filter(
          ([pid, sig]) => (pid === childPid || pid === -childPid!) && sig === 'SIGTERM',
        ).length;
      abort.abort();
      const sigtermsFromAbort = countSigterms();
      expect(sigtermsFromAbort).toBeGreaterThanOrEqual(1);
      // Wait for the actual finally event (unsubscribeAbort) rather than a fixed delay.
      await finallyReached;
      await new Promise((r) => setImmediate(r));
      expect(childPid).toBeTypeOf('number');
      // finally must not send any additional SIGTERM after abort already signalled the tree.
      expect(countSigterms()).toBe(sigtermsFromAbort);
      // Release the fake child only after streamTurn's finally has finished.
      try {
        process.kill(childPid!, 'SIGUSR1');
      } catch {
        /* already gone */
      }
      await pending.catch(() => {});

      expect(Number(fs.readFileSync(sigFile, 'utf-8'))).toBeGreaterThanOrEqual(1);
    } finally {
      killSpy.mockRestore();
      if (childPid) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
      fs.rmSync(sigFile, { force: true });
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15000);

  it('abort: args.signal kills a running kimi turn and the run fails instead of orphaning the child', async () => {
    // Fake kimi that would run for a minute; the runner is blocked in its
    // stdout loop the whole time, which iterator.return() alone cannot reach.
    const { bin, tmpDir } = makeFakeKimi(`
      console.log(JSON.stringify({ role: 'assistant', content: 'started' }));
      setTimeout(() => {}, 60_000);
    `);
    try {
      const abort = new AbortController();
      const runner = new KimiCodeAgentRunner(bin);
      const gen = runner.run(makeRunArgs(bin, tmpDir, { signal: abort.signal }))[Symbol.asyncIterator]();
      await gen.next(); // liveness
      await gen.next(); // 'started' — the fake is now alive and idle
      const pending = gen.next(); // blocked in stdout
      const start = Date.now();
      abort.abort();

      const outcome = await Promise.race([
        pending.then(() => 'resolved', (e) => `rejected: ${String(e)}`),
        new Promise<string>((r) => setTimeout(() => r('hung'), 5000)),
      ]);
      expect(outcome).toMatch(/^rejected: .*kimi exited with code/);
      expect(Date.now() - start).toBeLessThan(4000); // SIGTERM took it down; no 5s SIGKILL wait needed
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15000);

  it('abandoned stream: a child that ignores SIGTERM is SIGKILLed after the grace period, not left running', async () => {
    const pidFile = path.join(os.tmpdir(), `monomind-kimi-pid-${process.pid}-${Date.now()}`);
    const { bin, tmpDir } = makeFakeKimi(`
      require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      process.on('SIGTERM', () => {}); // wedged CLI: ignores SIGTERM
      console.log(JSON.stringify({ role: 'assistant', content: 'started' }));
      setTimeout(() => {}, 60_000);
    `);
    try {
      const runner = new KimiCodeAgentRunner(bin);
      const gen = runner.run(makeRunArgs(bin, tmpDir))[Symbol.asyncIterator]();
      await gen.next(); // liveness
      await gen.next(); // 'started' — generator parked at a yield, child alive
      const pid = Number(fs.readFileSync(pidFile, 'utf-8'));
      expect(isAlive(pid)).toBe(true);

      await gen.return(undefined); // consumer abandons the stream mid-turn

      // SIGTERM was ignored; the SIGKILL escalation fires after ~5s.
      const deadline = Date.now() + 8000;
      while (isAlive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      expect(isAlive(pid)).toBe(false);
    } finally {
      try { process.kill(Number(fs.readFileSync(pidFile, 'utf-8')), 'SIGKILL'); } catch { /* already gone */ }
      fs.rmSync(pidFile, { force: true });
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15000);
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
