/**
 * What the capture and event-logger hooks send to the dashboard, and to whom.
 * Each helper runs as its own process against loopback listeners of this file.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  beyondChallenges,
  closeListeners,
  genuine,
  given,
  IMPOSTORS,
  impostor,
  listen,
  PAIRED,
  writeIdentity,
} from './fake-dashboard.mjs';

const helpers = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.claude/helpers');
const posix = process.platform !== 'win32';

// Sends every connection meant for the default port to the test's listener, so
// no test can reach a dashboard that runs on this machine.
const REDIRECT = `
const net = require('net');
const fs = require('fs');
const connect = net.connect;
net.connect = (options, ...rest) => {
  fs.appendFileSync(process.env.ASKED_LOG, options.host + ':' + options.port + '\\n');
  return connect.call(net, { ...options, port: Number(process.env.STAND_IN_PORT) }, ...rest);
};
`;

const DESCRIPTION = 'review the billing migration';
const PROMPT = 'why does the rotation job fail';

let dir;
let mono;
let home;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-send-hook-'));
  mono = path.join(dir, '.monomind');
  home = path.join(dir, 'home');
  writeIdentity(home);
  fs.mkdirSync(path.join(mono, 'capture'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'redirect.cjs'), REDIRECT);
  fs.writeFileSync(
    path.join(mono, 'capture', 'active-run.json'),
    JSON.stringify({ org: 'a', runId: 'r', ts: Date.now() }),
  );
});

afterEach(async () => {
  await closeListeners();
  fs.rmSync(dir, { recursive: true, force: true });
});

const control = (record) =>
  fs.writeFileSync(path.join(mono, 'control.json'), JSON.stringify(record));
const at = (dash, host = '127.0.0.1') =>
  control({ url: `http://${host}:${dash.port}`, port: dash.port });
const token = (name = 'dashboard-token') => fs.writeFileSync(path.join(mono, name), PAIRED);
const linkedToken = () => {
  fs.writeFileSync(path.join(dir, 'elsewhere.txt'), PAIRED);
  fs.symlinkSync(path.join(dir, 'elsewhere.txt'), path.join(mono, 'dashboard-token'));
};

// Generous test-only hook time budgets so functional/security tests do not
// flake when the host is CPU-loaded; production defaults (500ms / 1000ms / 2000ms)
// are unchanged and exercised directly by the silent-listener test below.
const TEST_BUDGET_ENV = {
  MONOMIND_EVENT_LOGGER_FORWARD_MS: '8000',
  MONOMIND_EVENT_LOGGER_SAFETY_MS: '15000',
  MONOMIND_CAPTURE_WAIT_MS: '8000',
};

/** Run a helper to its end; resolves to how long that took and what it printed. */
function run(helper, event, input, { preload, env } = {}) {
  const started = Date.now();
  const child = spawn(
    process.execPath,
    [...(preload ? ['--require', preload] : []), path.join(helpers, helper), event],
    {
      cwd: dir,
      env: {
        ...process.env,
        ...TEST_BUDGET_ENV,
        CLAUDE_PROJECT_DIR: dir,
        HOME: home,
        USERPROFILE: home,
        ...env,
      },
      timeout: 20000,
    },
  );
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  child.stderr.on('data', (c) => (out += c));
  child.stdin.end(JSON.stringify(input));
  return new Promise((resolve) =>
    child.on('close', (code) => {
      const closedAt = Date.now();
      resolve({ code, out, ms: closedAt - started, closedAt });
    }),
  );
}

const spawnAgent = (options) =>
  run(
    'handlers/capture-handler.cjs',
    'subagent-start',
    { agent_type: 'reviewer', description: DESCRIPTION },
    options,
  );
const bash = () =>
  run('handlers/capture-handler.cjs', 'posttool', {
    tool_name: 'Bash',
    tool_input: { command: 'make release' },
    tool_response: 'ok',
  });
// Prompts leave the machine for the dashboard only when the user opts in.
const FORWARD_PROMPTS = { MONOMIND_FORWARD_PROMPTS: 'true' };
const promptWith = (env) => (options) =>
  run(
    'event-logger.cjs',
    'user-prompt',
    { prompt: PROMPT },
    { ...options, env: { ...env, ...options?.env } },
  );
const userPrompt = promptWith(FORWARD_PROMPTS);
const spooled = () => fs.readdirSync(path.join(mono, 'capture', 'spool'));
const posts = (dash) => dash.seen.filter((r) => r.method === 'POST');

const SENDERS = [
  ['capture-handler', spawnAgent, DESCRIPTION],
  ['event-logger', userPrompt, PROMPT],
];

describe.each(SENDERS)('%s', (_name, send, text) => {
  it.each(['127.0.0.1', 'localhost', '[::1]'])(
    'sends to the proven dashboard named as %s',
    async (host) => {
      const dash = await genuine();
      at(dash, host);
      token();
      expect((await send()).code).toBe(0);
      expect(posts(dash)).toHaveLength(1);
      expect(posts(dash)[0].url).toBe('/api/mastermind/event');
      expect(posts(dash)[0].headers['x-monomind-token']).toBe(PAIRED);
      expect(posts(dash)[0].body).toContain(text);
    },
    30000,
  );

  it('uses the token of the port', async () => {
    const dash = await genuine();
    at(dash);
    token(`dashboard-token-${dash.port}`);
    await send();
    expect(posts(dash)).toHaveLength(1);
  }, 30000);

  it.each(IMPOSTORS)(
    'sends neither content nor token to a listener that %s, and stays quiet',
    async (_how, how) => {
      const other = await impostor(how);
      at(other);
      token();
      const { code, out } = await send();
      expect(code).toBe(0);
      expect(other.seen.length).toBeGreaterThan(0);
      expect(beyondChallenges(other.seen)).toEqual([]);
      expect(given(other.seen)).not.toContain(PAIRED);
      expect(given(other.seen)).not.toContain(text);
      expect(out).not.toMatch(/verif|paired|identity|ECONN/i);
    },
    30000,
  );

  it('contacts nothing without a token', async () => {
    const dash = await genuine();
    at(dash);
    expect((await send()).code).toBe(0);
    expect(dash.seen).toEqual([]);
  }, 30000);

  // reason: the token is a symlink, which needs extra privileges on Windows
  it.skipIf(!posix)(
    'contacts nothing with a token only reachable through a link',
    async () => {
      const dash = await genuine();
      at(dash);
      linkedToken();
      await send();
      expect(dash.seen).toEqual([]);
    },
    30000,
  );

  it('gives up on a silent listener within the hook time', async () => {
    let firstSeenAt = null;
    const silent = await listen({
      proves: null,
      reply: () => {
        if (firstSeenAt === null) firstSeenAt = Date.now();
      },
    });
    at(silent);
    token();
    // Exercise the real production forward/capture timeout (500ms / 1000ms),
    // keeping only the safety-exit override so slow node boot under load does
    // not kill the child before it sends the challenge.
    const { code, closedAt } = await send({
      env: {
        MONOMIND_EVENT_LOGGER_FORWARD_MS: '',
        MONOMIND_CAPTURE_WAIT_MS: '',
        MONOMIND_EVENT_LOGGER_SAFETY_MS: '10000',
      },
    });
    expect(code).toBe(0);
    expect(silent.seen.length).toBeGreaterThan(0);
    expect(beyondChallenges(silent.seen)).toEqual([]);
    // Measure from when the silent listener actually received the challenge so
    // node process startup latency on a loaded host cannot cause a false failure.
    expect(closedAt - firstSeenAt).toBeLessThan(4000);
  }, 30000);
});

describe('capture-handler spool', () => {
  it('drops the spooled copy once the dashboard has the event', async () => {
    const dash = await genuine();
    at(dash);
    token();
    await bash();
    expect(spooled()).toEqual([]);
  }, 30000);

  it.each([
    ['an unproven listener', async () => at(await impostor(null))],
    ['an address that is not loopback', async () => control({ url: 'http://192.0.2.7:4999' })],
  ])(
    'keeps the event spooled for %s',
    async (_name, setup) => {
      await setup();
      token();
      await bash();
      expect(spooled()).toHaveLength(1);
    },
    30000,
  );

  it('contacts nothing for an address that is not loopback', async () => {
    const dash = await genuine();
    control({ url: `http://dashboard.invalid:${dash.port}` });
    token();
    await spawnAgent();
    expect(dash.seen).toEqual([]);
  }, 30000);
});

describe('capture-handler without a control.json', () => {
  const redirected = (dash) => ({
    preload: path.join(dir, 'redirect.cjs'),
    env: { ASKED_LOG: path.join(dir, 'asked.log'), STAND_IN_PORT: String(dash.port) },
  });
  const asked = () => {
    const log = path.join(dir, 'asked.log');
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  };

  it('contacts nothing without a token', async () => {
    const other = await impostor(null);
    await spawnAgent(redirected(other));
    expect(asked()).toEqual([]);
    expect(other.seen).toEqual([]);
  }, 30000);

  it('only challenges whatever holds the default port', async () => {
    const other = await impostor(null);
    token();
    await spawnAgent(redirected(other));
    expect(asked()).toEqual(['127.0.0.1:4242']);
    expect(beyondChallenges(other.seen)).toEqual([]);
    expect(given(other.seen)).not.toContain(DESCRIPTION);
  }, 30000);
});

describe('event-logger address', () => {
  it('connects to this machine whatever url control.json names', async () => {
    const dash = await genuine();
    control({ url: 'http://dashboard.invalid:4999', port: dash.port });
    token();
    await userPrompt();
    expect(posts(dash)).toHaveLength(1);
  }, 30000);
});

describe('event-logger prompts', () => {
  const logged = () => {
    const eventsDir = path.join(mono, 'events');
    return fs
      .readdirSync(eventsDir)
      .map((f) => fs.readFileSync(path.join(eventsDir, f), 'utf8'))
      .join('');
  };

  it.each([
    ['unset', { MONOMIND_FORWARD_PROMPTS: undefined }],
    ['false', { MONOMIND_FORWARD_PROMPTS: 'false' }],
    ['1', { MONOMIND_FORWARD_PROMPTS: '1' }],
    ['empty', { MONOMIND_FORWARD_PROMPTS: '' }],
  ])(
    'does not send a prompt to a proven dashboard when the opt-in is %s',
    async (_n, env) => {
      const dash = await genuine();
      at(dash);
      token();
      expect((await promptWith(env)()).code).toBe(0);
      expect(posts(dash)).toHaveLength(0);
      expect(given(dash.seen)).not.toContain(PROMPT);
      expect(logged()).toContain('user-prompt');
    },
    30000,
  );

  it('does not even look for a dashboard without the opt-in', async () => {
    const dash = await genuine();
    at(dash);
    token();
    await promptWith({ MONOMIND_FORWARD_PROMPTS: undefined })();
    expect(dash.seen).toEqual([]);
  }, 30000);

  it('still sends the other events without the opt-in', async () => {
    const dash = await genuine();
    at(dash);
    token();
    const result = await run('event-logger.cjs', 'notification', { message: 'build finished' });
    expect(result.code).toBe(0);
    expect(posts(dash)).toHaveLength(1);
    expect(posts(dash)[0].body).toContain('build finished');
  }, 30000);
});
