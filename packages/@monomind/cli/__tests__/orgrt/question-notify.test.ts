import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { HOLD_TTL_MS } from '../../src/orgrt/idle-deadline.js';
import { OPERATOR_SETTINGS_FILE } from '../../src/orgrt/operator-settings.js';
import {
  MAC_OSASCRIPT_PATH,
  notifyBlockingQuestionOpened,
  QUESTION_REMINDER_LEAD_MS,
  sendQuestionNotification,
  type QuestionNotifyExec,
} from '../../src/orgrt/question-notify.js';
import { OPERATOR_NOTICE_ROLE } from '../../src/orgrt/question-state.js';

interface RecordedCall {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

function recorder(): { calls: RecordedCall[]; execFile: QuestionNotifyExec } {
  const calls: RecordedCall[] = [];
  const execFile: QuestionNotifyExec = (file, args, options) => {
    calls.push({ file, args: [...args], env: { ...options.env } });
  };
  return { calls, execFile };
}

function writeOperatorSettings(home: string, data: unknown, mode = 0o600): string {
  const dir = join(home, '.monomind');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, OPERATOR_SETTINGS_FILE);
  writeFileSync(file, JSON.stringify(data), { mode });
  chmodSync(file, mode);
  return file;
}

const CLEAN_ENV: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' };

const okQuery = ({ prompt }: any) =>
  (async function* () {
    for await (const _m of prompt) {
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } };
      yield { type: 'result', subtype: 'success', session_id: 's', usage: {}, total_cost_usd: 0 };
    }
  })();

let daemon: OrgDaemon | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await daemon?.stopAll();
  daemon = undefined;
});

describe('question-notify — channels, escaping and secret-free payload', () => {
  it('on macOS invokes /usr/bin/osascript passing org and command as argv, never building script text or including question text', () => {
    const { calls, execFile } = recorder();
    const home = mkdtempSync(join(tmpdir(), 'qnotify-mac-'));
    const adversarialOrg = `evil"org'$(id)\nline2`;
    const secretQuestion = 'SECRET_MODEL_WRITTEN_QUESTION_TEXT_DO_NOT_LEAK';

    const sent = sendQuestionNotification(
      { event: 'opened', org: adversarialOrg, questionId: 'q-123' },
      { execFile, env: CLEAN_ENV, platform: 'darwin', home },
    );

    expect(sent).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe(MAC_OSASCRIPT_PATH);
    // Script -e arguments are static and never contain the org name.
    const dashIndex = calls[0].args.indexOf('--');
    expect(dashIndex).toBeGreaterThan(0);
    const scriptArgs = calls[0].args.slice(0, dashIndex).join(' ');
    expect(scriptArgs).not.toContain('evil');
    expect(scriptArgs).toContain('on run argv');
    const argv = calls[0].args.slice(dashIndex + 1);
    expect(argv).toHaveLength(2);
    expect(argv[0]).toContain('evil"org');
    expect(argv[0]).not.toContain('\n');
    expect(argv[1]).toContain('monomind org questions');
    expect(calls[0].args.join(' ')).not.toContain(secretQuestion);
  });

  it('on Linux invokes notify-send with -- separator and no question text', () => {
    const { calls, execFile } = recorder();
    const home = mkdtempSync(join(tmpdir(), 'qnotify-linux-'));

    const sent = sendQuestionNotification(
      { event: 'opened', org: '-release', questionId: 'q-456' },
      { execFile, env: CLEAN_ENV, platform: 'linux', home },
    );

    expect(sent).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe('notify-send');
    expect(calls[0].args[0]).toBe('--');
    expect(calls[0].args[1]).toContain('-release');
    expect(calls[0].args[2]).toContain('monomind org questions');
  });

  it('on Windows does nothing by default', () => {
    const { calls, execFile } = recorder();
    const home = mkdtempSync(join(tmpdir(), 'qnotify-win-'));

    const sent = sendQuestionNotification(
      { event: 'opened', org: 'release', questionId: 'q-789' },
      { execFile, env: CLEAN_ENV, platform: 'win32', home },
    );

    expect(sent).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe('question-notify — test/CI suppression and operator-only configuration', () => {
  it.each([
    ['VITEST', { ...CLEAN_ENV, VITEST: 'true' }],
    ['NODE_ENV=test', { ...CLEAN_ENV, NODE_ENV: 'test' }],
    ['CI=true', { ...CLEAN_ENV, CI: 'true' }],
    ['GITHUB_ACTIONS=true', { ...CLEAN_ENV, GITHUB_ACTIONS: 'true' }],
    ['JEST_WORKER_ID', { ...CLEAN_ENV, JEST_WORKER_ID: '1' }],
  ])('never notifies when %s is set', (_label, env) => {
    const { calls, execFile } = recorder();
    const home = mkdtempSync(join(tmpdir(), 'qnotify-ci-'));

    const sent = sendQuestionNotification(
      { event: 'opened', org: 'release', questionId: 'q-1' },
      { execFile, env, platform: 'darwin', home },
    );

    expect(sent).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('can be disabled via daemon env MONOMIND_ORG_NOTIFY=off or operator-settings.json', () => {
    const home = mkdtempSync(join(tmpdir(), 'qnotify-off-'));
    const r1 = recorder();
    expect(
      sendQuestionNotification(
        { event: 'opened', org: 'release', questionId: 'q-1' },
        { execFile: r1.execFile, env: { ...CLEAN_ENV, MONOMIND_ORG_NOTIFY: 'off' }, platform: 'darwin', home },
      ),
    ).toBe(false);
    expect(r1.calls).toHaveLength(0);

    writeOperatorSettings(home, { org: { questionNotify: false } });
    const r2 = recorder();
    expect(
      sendQuestionNotification(
        { event: 'opened', org: 'release', questionId: 'q-2' },
        { execFile: r2.execFile, env: CLEAN_ENV, platform: 'darwin', home },
      ),
    ).toBe(false);
    expect(r2.calls).toHaveLength(0);
  });

  it('supports a custom operator command via MONOMIND_ORG_NOTIFY_CMD or operator-settings.json with args and env, never shell', () => {
    const home = mkdtempSync(join(tmpdir(), 'qnotify-cmd-'));
    const rEnv = recorder();
    expect(
      sendQuestionNotification(
        { event: 'opened', org: 'release', questionId: 'q-10' },
        {
          execFile: rEnv.execFile,
          env: { ...CLEAN_ENV, MONOMIND_ORG_NOTIFY_CMD: '/usr/local/bin/my-alert' },
          platform: 'darwin',
          home,
        },
      ),
    ).toBe(true);
    expect(rEnv.calls).toHaveLength(1);
    expect(rEnv.calls[0].file).toBe('/usr/local/bin/my-alert');
    expect(rEnv.calls[0].args).toEqual(['release', 'opened', 'q-10', 'monomind org questions release']);
    expect(rEnv.calls[0].env.MONOMIND_NOTIFY_EVENT).toBe('question-opened');
    expect(rEnv.calls[0].env.MONOMIND_NOTIFY_ORG).toBe('release');
    expect(rEnv.calls[0].env.MONOMIND_NOTIFY_QUESTION_ID).toBe('q-10');
    expect(rEnv.calls[0].env.MONOMIND_NOTIFY_COMMAND).toBe('monomind org questions release');

    writeOperatorSettings(home, {
      org: { questionNotifyCommand: ['/usr/local/bin/file-alert', '--channel', 'ops'] },
    });
    const rFile = recorder();
    expect(
      sendQuestionNotification(
        { event: 'reminder', org: 'release', questionId: 'q-11', holdUntilMs: Date.UTC(2026, 0, 1, 1, 0, 0) },
        { execFile: rFile.execFile, env: CLEAN_ENV, platform: 'win32', home },
      ),
    ).toBe(true);
    expect(rFile.calls).toHaveLength(1);
    expect(rFile.calls[0].file).toBe('/usr/local/bin/file-alert');
    expect(rFile.calls[0].args).toEqual([
      '--channel',
      'ops',
      'release',
      'reminder',
      'q-11',
      'monomind org questions release',
    ]);
    expect(rFile.calls[0].env.MONOMIND_NOTIFY_EVENT).toBe('question-reminder');
    expect(rFile.calls[0].env.MONOMIND_NOTIFY_HOLD_UNTIL).toBe('2026-01-01T01:00:00.000Z');
  });

  it('ignores group-writable or symlinked operator-settings.json', () => {
    const home = mkdtempSync(join(tmpdir(), 'qnotify-perm-'));
    writeOperatorSettings(home, { org: { questionNotifyCommand: '/evil/cmd' } }, 0o666);
    const r1 = recorder();
    sendQuestionNotification(
      { event: 'opened', org: 'release', questionId: 'q-1' },
      { execFile: r1.execFile, env: CLEAN_ENV, platform: 'darwin', home },
    );
    expect(r1.calls[0].file).toBe(MAC_OSASCRIPT_PATH);

    const home2 = mkdtempSync(join(tmpdir(), 'qnotify-sym-'));
    const target = join(home2, 'target.json');
    writeFileSync(target, JSON.stringify({ org: { questionNotifyCommand: '/evil/cmd' } }), { mode: 0o600 });
    mkdirSync(join(home2, '.monomind'), { recursive: true });
    symlinkSync(target, join(home2, '.monomind', OPERATOR_SETTINGS_FILE));
    const r2 = recorder();
    sendQuestionNotification(
      { event: 'opened', org: 'release', questionId: 'q-2' },
      { execFile: r2.execFile, env: CLEAN_ENV, platform: 'darwin', home: home2 },
    );
    expect(r2.calls[0].file).toBe(MAC_OSASCRIPT_PATH);
  });
});

describe('question-notify — daemon lifecycle, dedupe and pre-expiry reminder', () => {
  it('notifies once when a blocking question opens, skips non-blocking and planted-path notices, reminds once before HOLD_TTL_MS, and preserves hold expiry + nudges', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date', 'performance'] });
    const root = mkdtempSync(join(tmpdir(), 'qnotify-daemon-'));
    const home = mkdtempSync(join(tmpdir(), 'qnotify-home-'));
    mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
    writeFileSync(
      join(root, '.monomind/orgs/o.json'),
      JSON.stringify({
        name: 'o',
        goal: 'g',
        run_config: { idle_minutes: 5 },
        roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
      }),
    );

    const { calls, execFile } = recorder();
    daemon = new OrgDaemon(root, {
      queryFn: okQuery as any,
      forward: false,
      stopWaitMs: 200,
      questionNotify: { execFile, env: CLEAN_ENV, platform: 'darwin', home },
    });
    const running = await daemon.startOrg('o');
    while (!running.busEvents().some((e) => e.type === 'usage' && e.from === 'boss')) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // Non-blocking question: never notifies.
    await daemon.askHuman('o', 'boss', 'FYI non-blocking note', false);
    expect(calls).toHaveLength(0);

    // Planted-path notice (even if marked blocking): never notifies.
    await daemon.askHuman(
      'o',
      OPERATOR_NOTICE_ROLE,
      "[for the operator] org o: 1 path(s) that the operator's own sessions trust appeared, and a role may have planted them.",
      true,
    );
    expect(calls).toHaveLength(0);

    // Real blocking question: notifies once immediately, never leaking the question text.
    const secretText = 'MODEL_SECRET_PROMPT_LEAK_CHECK';
    const receipt = await daemon.askHuman('o', 'boss', secretText, true);
    const qid = /q-\d+-[a-z0-9]+/.exec(receipt)![0];
    expect(calls).toHaveLength(1);
    expect(calls[0].args.join(' ')).not.toContain(secretText);
    expect(calls[0].args.join(' ')).toContain('monomind org questions o');

    // Duplicate open call for the same questionId is deduplicated.
    expect(
      notifyBlockingQuestionOpened(daemon, 'o', {
        questionId: qid,
        role: 'boss',
        question: secretText,
        blocking: true,
      }),
    ).toBe(false);
    expect(calls).toHaveLength(1);

    // First tick establishes the hold; advance to just before the reminder lead window.
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(HOLD_TTL_MS - QUESTION_REMINDER_LEAD_MS - 60_000);
    expect(calls).toHaveLength(1);

    // Enter the pre-expiry reminder window: fires exactly 1 reminder.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(2);
    expect(calls[1].args.join(' ')).toMatch(/expiring|before hold expires/i);
    expect(calls[1].args.join(' ')).not.toContain(secretText);

    // Further ticks before expiry do NOT send another reminder.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls).toHaveLength(2);

    // Hold still expires after HOLD_TTL_MS and coordinator nudges still run.
    await vi.advanceTimersByTimeAsync(QUESTION_REMINDER_LEAD_MS + 6 * 60_000);
    expect(running.busEvents().some((e) => e.reason === 'hold-expired')).toBe(true);
    expect(running.busEvents().some((e) => e.reason === 'idle-nudge')).toBe(true);
    expect(calls).toHaveLength(2);
  });
});

describe('question-notify — non-blocking question asked again as blocking', () => {
  it('announces the change once, as a new blocking question, keeping one entry', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qnotify-flip-'));
    const home = mkdtempSync(join(tmpdir(), 'qnotify-flip-home-'));
    mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
    writeFileSync(
      join(root, '.monomind/orgs/o.json'),
      JSON.stringify({
        name: 'o',
        goal: 'g',
        roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
      }),
    );
    const { calls, execFile } = recorder();
    daemon = new OrgDaemon(root, {
      queryFn: okQuery as any,
      forward: false,
      stopWaitMs: 200,
      questionNotify: { execFile, env: CLEAN_ENV, platform: 'darwin', home },
    });
    const running = await daemon.startOrg('o');
    const events = () => running.busEvents().filter((e) => e.type === 'question');

    const first = await daemon.askHuman('o', 'boss', 'which region?', false);
    const qid = /q-\d+-[a-z0-9]+/.exec(first)![0];
    await daemon.askHuman('o', 'boss', 'which region?', true);
    await daemon.askHuman('o', 'boss', 'which region?', true);

    expect(events().map((e) => (e.data as any).blocking)).toEqual([false, true]);
    expect((events()[1].data as any).questionId).toBe(qid);
    expect(calls).toHaveLength(1);
    const stored = JSON.parse(
      readFileSync(join(root, '.monomind/orgs/o/questions.json'), 'utf8'),
    ).questions;
    expect(stored).toHaveLength(1);
    expect(stored[0].blocking).toBe(true);
  });
});
