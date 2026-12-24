/**
 * Tests for .claude/helpers/handlers/capture-handler.cjs
 * Covers deriveSubagentSuccess and parseJSONLForData's lastToolError signal —
 * the fix for the routing-feedback success flag being permanently 100% true
 * (deriveSubagentSuccess previously only matched literal keywords in the
 * subagent's final text message, which real failures rarely use) — plus
 * handleSubagentStop's cross-subagent scoping fix (a sibling subagent's
 * transcript created concurrently used to get folded into this subagent's
 * own success/failure record under the project's default multi-agent
 * swarm topology).
 */

import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const CH_PATH = path.resolve(__dirname, '../../.claude/helpers/handlers/capture-handler.cjs');

function loadCH() {
  delete require.cache[CH_PATH];
  return require(CH_PATH);
}

let tmpDir;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-test-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeTranscript(lines) {
  const p = path.join(tmpDir, 'transcript.jsonl');
  fs.writeFileSync(p, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf-8');
  return p;
}

describe('deriveSubagentSuccess', () => {
  it('returns true for an empty summary with no tool error', () => {
    const { deriveSubagentSuccess } = loadCH();
    expect(deriveSubagentSuccess('', false)).toBe(true);
  });

  it('returns false when the summary contains a failure keyword', () => {
    const { deriveSubagentSuccess } = loadCH();
    expect(deriveSubagentSuccess('The build failed', false)).toBe(false);
  });

  it('returns false when lastToolError is true even without keywords', () => {
    const { deriveSubagentSuccess } = loadCH();
    expect(deriveSubagentSuccess('I was unable to locate the config file', true)).toBe(false);
  });

  it('returns true when summary has no keywords and no tool error', () => {
    const { deriveSubagentSuccess } = loadCH();
    expect(deriveSubagentSuccess('Implemented the feature and added tests', false)).toBe(true);
  });
});

describe('parseJSONLForData lastToolError', () => {
  it('is true when the last tool_result in the transcript is an error', () => {
    const { parseJSONLForData } = loadCH();
    const p = writeTranscript([
      { message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash' }] } },
      {
        message: {
          role: 'user',
          content: [{ type: 'tool_result', is_error: true, content: 'fatal: lock exists' }],
        },
      },
    ]);
    expect(parseJSONLForData(p).lastToolError).toBe(true);
  });

  it('is false when the last tool_result succeeded, even if an earlier one errored', () => {
    const { parseJSONLForData } = loadCH();
    const p = writeTranscript([
      {
        message: {
          role: 'user',
          content: [{ type: 'tool_result', is_error: true, content: 'first attempt failed' }],
        },
      },
      { message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash' }] } },
      {
        message: {
          role: 'user',
          content: [{ type: 'tool_result', is_error: false, content: 'ok' }],
        },
      },
    ]);
    expect(parseJSONLForData(p).lastToolError).toBe(false);
  });

  it('is false when the transcript has no tool_result blocks', () => {
    const { parseJSONLForData } = loadCH();
    const p = writeTranscript([
      { message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
    ]);
    expect(parseJSONLForData(p).lastToolError).toBe(false);
  });
});

describe('handleSubagentStop cross-subagent scoping', () => {
  let projectDir, fakeHome, claudeDir;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-proj-'));
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-home-'));
    const encoded = projectDir.replace(/[^A-Za-z0-9]/g, '-');
    claudeDir = path.join(fakeHome, '.claude', 'projects', encoded);
    fs.mkdirSync(claudeDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  function runHook(eventType, hookInput) {
    return execFileSync('node', [CH_PATH, eventType], {
      input: JSON.stringify(hookInput),
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: projectDir,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        CLAUDE_CONFIG_DIR: '',
      },
      encoding: 'utf-8',
    });
  }

  function readOutcomes() {
    const p = path.join(projectDir, '.monomind', 'routing-feedback.jsonl');
    if (!fs.existsSync(p)) return [];
    return fs
      .readFileSync(p, 'utf-8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }

  it("does not let a concurrent sibling subagent's failure contaminate this subagent's success record", () => {
    const transcriptA = path.join(claudeDir, 'agent-A.jsonl');
    const transcriptB = path.join(claudeDir, 'agent-B.jsonl');

    // A starts — snapshot taken before either transcript file exists.
    runHook('subagent-start', {
      transcript_path: transcriptA,
      agentType: 'coder',
      agentDesc: 'task A',
    });

    // Sibling B's transcript appears (created after A's snapshot) — B FAILS.
    fs.writeFileSync(
      transcriptB,
      `${[
        { message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash' }] } },
        {
          message: {
            role: 'user',
            content: [{ type: 'tool_result', is_error: true, content: 'B failed' }],
          },
        },
        { message: { role: 'assistant', content: [{ type: 'text', text: 'B is done.' }] } },
      ]
        .map((l) => JSON.stringify(l))
        .join('\n')}\n`,
    );

    // A's own transcript appears too — A SUCCEEDS.
    fs.writeFileSync(
      transcriptA,
      `${[
        { message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash' }] } },
        {
          message: {
            role: 'user',
            content: [{ type: 'tool_result', is_error: false, content: 'A succeeded' }],
          },
        },
        {
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'A finished successfully.' }],
          },
        },
      ]
        .map((l) => JSON.stringify(l))
        .join('\n')}\n`,
    );

    // A stops. Both files are "new" relative to A's start-snapshot — this must
    // only attribute A's own transcript, not sibling B's, to A's record.
    runHook('subagent-stop', { transcript_path: transcriptA });

    const outcomes = readOutcomes();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].intelligenceFeedback).toBe(true);
  });

  it('falls back to the directory-wide new-files diff when transcript_path is absent', () => {
    // Older Claude Code payload shape (no transcript_path) — single-subagent
    // case should still work via the fallback path.
    runHook('subagent-start', { agentType: 'coder' });
    const transcript = path.join(claudeDir, 'solo-agent.jsonl');
    fs.writeFileSync(
      transcript,
      `${[
        { message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash' }] } },
        {
          message: {
            role: 'user',
            content: [{ type: 'tool_result', is_error: false, content: 'ok' }],
          },
        },
        { message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
      ]
        .map((l) => JSON.stringify(l))
        .join('\n')}\n`,
    );
    runHook('subagent-stop', {});

    const outcomes = readOutcomes();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].intelligenceFeedback).toBe(true);
  });
});

describe('handleSubagentStop routing-feedback (per-subagent, session-boundary-independent)', () => {
  let projectDir, fakeHome, claudeDir;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-rf-proj-'));
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-rf-home-'));
    const encoded = projectDir.replace(/[^A-Za-z0-9]/g, '-');
    claudeDir = path.join(fakeHome, '.claude', 'projects', encoded);
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(path.join(projectDir, '.monomind'), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, '.monomind', 'last-route.json'),
      JSON.stringify({
        routeId: 'route-rf',
        sessionId: 'sess-rf',
        agent: 'coder',
        confidence: 0.85,
        prompt: 'test',
      }),
    );
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  function runHook(eventType, hookInput) {
    return execFileSync('node', [CH_PATH, eventType], {
      input: JSON.stringify(hookInput),
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: projectDir,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        CLAUDE_CONFIG_DIR: '',
      },
      encoding: 'utf-8',
    });
  }

  function readFeedback() {
    const p = path.join(projectDir, '.monomind', 'routing-feedback.jsonl');
    if (!fs.existsSync(p)) return [];
    return fs
      .readFileSync(p, 'utf-8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }

  function stopOneSubagent(name, isError) {
    const transcript = path.join(claudeDir, `${name}.jsonl`);
    runHook('subagent-start', { transcript_path: transcript, agentType: 'coder', agentDesc: name });
    fs.writeFileSync(
      transcript,
      `${[
        { message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash' }] } },
        {
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', is_error: isError, content: isError ? 'failed' : 'ok' },
            ],
          },
        },
        { message: { role: 'assistant', content: [{ type: 'text', text: `${name} done.` }] } },
      ]
        .map((l) => JSON.stringify(l))
        .join('\n')}\n`,
    );
    runHook('subagent-stop', { transcript_path: transcript, session_id: 'sess-rf' });
  }

  it('grows routing-feedback.jsonl from SubagentStop alone — never depends on SessionEnd firing', () => {
    // 3 full start+stop subprocess round-trips (~6s each observed elsewhere
    // in this file) exceed vitest's 10s default; give it more headroom.
    // Reproduces a real production scenario: a `monomind org run` daemon session
    // that stays open for days without ever triggering SessionEnd. Previously
    // routing-feedback.jsonl (fed only by SessionEnd) would never grow no matter
    // how much real subagent activity happened — session-end is never invoked here.
    stopOneSubagent('agent-1', false);
    stopOneSubagent('agent-2', true);
    stopOneSubagent('agent-3', false);

    const entries = readFeedback();
    expect(entries).toHaveLength(3);
    expect(entries.map((e) => e.intelligenceFeedback)).toEqual([true, false, true]);
    expect(entries.every((e) => e.suggestedAgent === 'coder')).toBe(true);
  }, 30000);

  it('logs the spawned agent as actualAgent and the session pick as suggestedAgent, joined by routeId', () => {
    fs.mkdirSync(path.join(projectDir, '.monomind', 'routes'), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, '.monomind', 'routes', 'sess-7.json'),
      JSON.stringify({
        routeId: 'route-7',
        sessionId: 'sess-7',
        agent: 'Security Engineer',
        agentSlug: 'engineering-security-engineer',
        confidence: 0.9,
      }),
    );
    fs.writeFileSync(
      path.join(projectDir, '.monomind', 'route-outcomes.jsonl'),
      `${JSON.stringify({ routeId: 'route-7', recommendedAgent: 'Security Engineer' })}\n`,
    );
    const transcript = path.join(claudeDir, 'sec.jsonl');
    runHook('subagent-start', {
      transcript_path: transcript,
      agent_type: 'coder',
      session_id: 'sess-7',
    });
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({ message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } })}\n`,
    );
    runHook('subagent-stop', {
      transcript_path: transcript,
      agent_type: 'coder',
      agent_id: 'agent-abc',
      session_id: 'sess-7',
    });
    const [entry] = readFeedback();
    expect(entry).toMatchObject({
      agentId: 'agent-abc',
      actualAgent: 'coder',
      suggestedAgent: 'security-engineer',
      followed: false,
      routeId: 'route-7',
      confidence: 0.9,
    });
    const rec = JSON.parse(
      fs.readFileSync(path.join(projectDir, '.monomind', 'route-outcomes.jsonl'), 'utf-8').trim(),
    );
    expect(rec).toMatchObject({ agentActuallyUsed: 'coder', subagentSuccess: true });
  });

  it('skips writing when the agent slug is a non-agent placeholder', () => {
    const transcript = path.join(claudeDir, 'unknown-agent.jsonl');
    runHook('subagent-start', { transcript_path: transcript }); // no agentType -> 'unknown'
    fs.writeFileSync(
      transcript,
      `${[
        { message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash' }] } },
        {
          message: {
            role: 'user',
            content: [{ type: 'tool_result', is_error: false, content: 'ok' }],
          },
        },
        { message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
      ]
        .map((l) => JSON.stringify(l))
        .join('\n')}\n`,
    );
    runHook('subagent-stop', { transcript_path: transcript });

    expect(readFeedback()).toHaveLength(0);
  });
});

describe('Claude project-dir encoding', () => {
  const FS_HELPERS = path.resolve(__dirname, '../../.claude/helpers/utils/fs-helpers.cjs');
  let projectDir, fakeHome, configDir;
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;

  beforeEach(() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-enc-'));
    projectDir = path.join(root, '.monoagent', 'ws_1');
    fs.mkdirSync(projectDir, { recursive: true });
    fakeHome = path.join(root, 'home');
    configDir = path.join(root, 'cfg');
    fs.mkdirSync(fakeHome, { recursive: true });
  });

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    fs.rmSync(path.dirname(path.dirname(projectDir)), { recursive: true, force: true });
  });

  it('turns every non-alphanumeric character into "-" and honours CLAUDE_CONFIG_DIR', () => {
    const { claudeProjectDir } = require(FS_HELPERS);
    delete process.env.CLAUDE_CONFIG_DIR;
    expect(path.basename(claudeProjectDir('/home/u/.monoagent/ws_1'))).toBe(
      '-home-u--monoagent-ws-1',
    );
    expect(claudeProjectDir('/home/u/.monoagent/ws_1')).toBe(
      path.join(os.homedir(), '.claude', 'projects', '-home-u--monoagent-ws-1'),
    );
    process.env.CLAUDE_CONFIG_DIR = '/x/cfg';
    expect(claudeProjectDir('/a/b.c')).toBe(path.join('/x/cfg', 'projects', '-a-b-c'));
  });

  it('finds the transcripts of a dotted project path under CLAUDE_CONFIG_DIR', () => {
    const claudeDir = path.join(configDir, 'projects', projectDir.replace(/[^A-Za-z0-9]/g, '-'));
    fs.mkdirSync(claudeDir, { recursive: true });
    const env = {
      ...process.env,
      CLAUDE_PROJECT_DIR: projectDir,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      CLAUDE_CONFIG_DIR: configDir,
    };
    execFileSync('node', [CH_PATH, 'subagent-start'], {
      input: JSON.stringify({ agentType: 'coder' }),
      env,
    });
    fs.writeFileSync(
      path.join(claudeDir, 'solo.jsonl'),
      `${JSON.stringify({ message: { role: 'assistant', usage: { input_tokens: 7, output_tokens: 3 }, content: [{ type: 'text', text: 'Done.' }] } })}\n`,
    );
    execFileSync('node', [CH_PATH, 'subagent-stop'], { input: '{}', env });
    const lines = fs
      .readFileSync(path.join(projectDir, '.monomind', 'capture', 'unattributed.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines.at(-1)).toMatchObject({
      tokens_in: 7,
      tokens_out: 3,
      capturedFiles: ['solo.jsonl'],
    });
  });
});

describe('handleSubagentStop with agent_id / agent_transcript_path', () => {
  let projectDir, fakeHome, claudeDir;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-sub-proj-'));
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-sub-home-'));
    claudeDir = path.join(
      fakeHome,
      '.claude',
      'projects',
      projectDir.replace(/[^A-Za-z0-9]/g, '-'),
    );
    fs.mkdirSync(path.join(claudeDir, 'sess-1', 'subagents'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  function runHook(eventType, hookInput) {
    return execFileSync('node', [CH_PATH, eventType], {
      input: JSON.stringify(hookInput),
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: projectDir,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        CLAUDE_CONFIG_DIR: '',
      },
      encoding: 'utf-8',
    });
  }

  function turn(text, tin, tout) {
    return JSON.stringify({
      message: {
        role: 'assistant',
        usage: { input_tokens: tin, output_tokens: tout },
        content: [{ type: 'text', text }],
      },
    });
  }

  it("takes each concurrent subagent's tokens and summary from its own transcript", () => {
    // Real SubagentStart/Stop payloads carry the PARENT transcript in
    // transcript_path and the subagent's own one in agent_transcript_path.
    const parent = path.join(claudeDir, 'sess-1.jsonl');
    fs.writeFileSync(parent, `${turn('parent text', 1000, 500)}\n`);
    const own = (id) => path.join(claudeDir, 'sess-1', 'subagents', `agent-${id}.jsonl`);
    const payload = (id) => ({
      transcript_path: parent,
      agent_id: id,
      agent_transcript_path: own(id),
      agent_type: 'coder',
    });

    runHook('subagent-start', payload('a1'));
    runHook('subagent-start', payload('b2'));
    fs.writeFileSync(own('a1'), `${turn('A is done.', 10, 2)}\n`);
    fs.writeFileSync(own('b2'), `${turn('B is done.', 20, 4)}\n`);
    runHook('subagent-stop', { ...payload('a1'), last_assistant_message: 'A final answer' });
    runHook('subagent-stop', payload('b2'));

    const entries = fs
      .readFileSync(path.join(projectDir, '.monomind', 'capture', 'unattributed.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ tokens_in: 10, tokens_out: 2, summary: 'A final answer' });
    expect(entries[1]).toMatchObject({ tokens_in: 20, tokens_out: 4, summary: 'B is done.' });
    // Each start kept its own snapshot; both were consumed by their stops.
    const snaps = fs
      .readdirSync(path.join(projectDir, '.monomind', 'capture'))
      .filter((f) => f.startsWith('snap-'));
    expect(snaps).toEqual([]);
  });
});

describe('readStdin timer', () => {
  let projectDir;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-timer-proj-'));
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  // Regression test for the un-unref'd 3s setTimeout in readStdin(): with
  // .unref() missing, resolve({}) on 'end' fired immediately but the dangling
  // timer kept the event loop alive for the rest of the 3s window before the
  // process could exit — every SubagentStart/SubagentStop paid that tail.
  it('lets the process exit well before the 3s stdin-read timeout once stdin closes', () => {
    const start = Date.now();
    execFileSync('node', [CH_PATH, 'subagent-start'], {
      input: '',
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: projectDir,
        HOME: projectDir,
        USERPROFILE: projectDir,
      },
      encoding: 'utf-8',
    });
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('exits after the stdin-read timeout when stdin is left open', async () => {
    const child = spawn('node', [CH_PATH, 'pretool'], {
      stdio: ['pipe', 'ignore', 'ignore'],
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: projectDir,
        HOME: projectDir,
        USERPROFILE: projectDir,
      },
    });
    const start = Date.now();
    const exited = await new Promise((resolve) => {
      const kill = setTimeout(() => {
        child.kill();
        resolve(false);
      }, 6000);
      child.on('exit', () => {
        clearTimeout(kill);
        resolve(true);
      });
    });
    expect(exited).toBe(true);
    expect(Date.now() - start).toBeLessThan(4500);
  }, 10000);
});
