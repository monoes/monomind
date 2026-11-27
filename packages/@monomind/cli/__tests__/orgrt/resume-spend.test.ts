// #863: a resumed Claude session's process starts its running totals from the
// ones its transcript records (`cost-state`), so what an earlier process of that
// session already added to a role's budgets must not be added again, and what it
// spent without reporting must still be. The real daemon, session loop and Claude
// runner over a scripted SDK query that keeps the transcript the way Claude Code
// does: no CLI, no network.
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { generateChecksum } from '../../src/orgrt/checkpoint.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';

const ORG = 'resume-spend';
/** What every scripted turn really spends. */
const TURN = { usd: 0.5, tokens: 100 };

type Script = {
  /** The process dies on this prompt (1-based, across processes) after its
   *  model call, before the result. */
  crashOn?: number;
  /** The CLI is killed before it can record any cost-state. */
  noCostState?: boolean;
  /** The same, for the process that answers this prompt only. */
  killedOn?: number;
  /** This prompt's turn stays open after its model call until it is aborted. */
  hangOn?: number;
};

/** A scripted Claude Code: one transcript per session id under `config`. */
function fakeClaude(config: string, script: Script = {}) {
  const project = join(config, 'projects', '-p');
  mkdirSync(project, { recursive: true });
  const transcript = (sid: string) => join(project, `${sid}.jsonl`);
  const restored = (sid: string): { usd: number; tokens: number } => {
    let text = '';
    try {
      text = readFileSync(transcript(sid), 'utf8');
    } catch {
      return { usd: 0, tokens: 0 };
    }
    const last = text
      .split('\n')
      .filter((l) => l.startsWith('{"type":"cost-state"'))
      .at(-1);
    if (!last) return { usd: 0, tokens: 0 };
    const s = JSON.parse(last);
    return { usd: s.totalCostUSD, tokens: s.modelUsage.m.inputTokens };
  };
  const modelUsage = (tokens: number) => ({
    m: {
      inputTokens: tokens,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    },
  });
  let sessions = 0;
  let prompts = 0;
  const log = { results: 0, hung: false, resumes: [] as Array<string | undefined> };
  const query = ({ prompt, options }: any) =>
    (async function* () {
      const sid: string = options?.resume ?? `sid-${++sessions}`;
      log.resumes.push(options?.resume);
      const total = restored(sid);
      appendFileSync(transcript(sid), '{"type":"last-prompt"}\n');
      const record = () => {
        if (script.noCostState || prompts === script.killedOn) return;
        appendFileSync(
          transcript(sid),
          `${JSON.stringify({
            type: 'cost-state',
            sessionId: sid,
            totalCostUSD: total.usd,
            modelUsage: modelUsage(total.tokens),
          })}\n`,
        );
      };
      for await (const _m of prompt) {
        total.usd += TURN.usd;
        total.tokens += TURN.tokens;
        const usage = { input_tokens: TURN.tokens, output_tokens: 0 };
        yield {
          type: 'assistant',
          session_id: sid,
          message: { id: `msg-${++prompts}`, content: [], usage },
        };
        if (prompts === script.hangOn) {
          record();
          log.hung = true;
          await new Promise((_resolve, reject) => {
            const signal: AbortSignal = options.abortController.signal;
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        if (prompts === script.crashOn) {
          record();
          throw new Error('scripted crash');
        }
        record();
        log.results++;
        yield {
          type: 'result',
          subtype: 'success',
          session_id: sid,
          usage,
          total_cost_usd: total.usd,
          modelUsage: modelUsage(total.tokens),
        };
      }
    })();
  return { query: query as any, log };
}

describe('org budgets across a resumed Claude session (#863)', () => {
  let root: string;
  let config: string;
  const runtimeFile = () => join(root, '.monomind', 'orgs', ORG, 'runtime.json');

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'resume-spend-'));
    config = join(root, 'claude-config');
    mkdirSync(join(root, '.monomind', 'orgs'), { recursive: true });
    vi.stubEnv('CLAUDE_CONFIG_DIR', config);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function define(boss: Record<string, unknown> = {}): void {
    writeFileSync(
      join(root, '.monomind', 'orgs', `${ORG}.json`),
      JSON.stringify({
        name: ORG,
        goal: 'g',
        roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null, ...boss }],
        run_config: { idle_minutes: 0 },
      }),
    );
  }

  const daemon = (query: any) =>
    new OrgDaemon(root, {
      queryFn: query,
      forward: false,
      crossProcess: false,
      stopWaitMs: 500,
      crashBackoffsMs: [5, 5, 5],
    });

  const until = (check: () => boolean) =>
    vi.waitFor(() => expect(check()).toBe(true), { timeout: 5000, interval: 10 });

  /** What the boss's budgets hold after `turns` real turns. */
  function expectSpend(d: OrgDaemon, turns: number): void {
    const boss = d.getOrg(ORG)!.agents.get('boss')!;
    expect(boss.policy.usageUsd).toBeCloseTo(turns * TURN.usd, 10);
    expect(boss.metrics.costUsd).toBeCloseTo(turns * TURN.usd, 10);
    expect(boss.policy.usage).toBe(turns * TURN.tokens);
  }

  /** Start, run the opening turn, stop. */
  async function firstRun(claude: ReturnType<typeof fakeClaude>): Promise<void> {
    const d = daemon(claude.query);
    await d.startOrg(ORG);
    await until(() => claude.log.results === 1);
    await until(() => d.getOrg(ORG)!.agents.get('boss')!.policy.usageUsd > 0);
    await d.stopOrg(ORG);
  }

  async function resume(claude: ReturnType<typeof fakeClaude>, results: number) {
    const d = daemon(claude.query);
    await d.startOrg(ORG, undefined, { resume: true });
    await until(() => claude.log.results === results);
    await new Promise((r) => setTimeout(r, 20));
    return d;
  }

  function editCheckpoint(edit: (boss: any) => void): void {
    const rt = JSON.parse(readFileSync(runtimeFile(), 'utf8'));
    edit(rt.checkpoint.roleState.boss);
    const { checksum: _old, ...state } = rt.checkpoint;
    rt.checkpoint.checksum = generateChecksum(state);
    writeFileSync(runtimeFile(), JSON.stringify(rt));
  }

  it('counts each turn once across org stop and org run --resume, repeatedly', async () => {
    define();
    const claude = fakeClaude(config);
    await firstRun(claude);
    let d = await resume(claude, 2);
    expect(claude.log.resumes).toEqual([undefined, 'sid-1']);
    expectSpend(d, 2);
    await d.stopOrg(ORG);
    d = await resume(claude, 3);
    expectSpend(d, 3);
    await d.stopOrg(ORG);
  });

  it('does not count restored totals again on a checkpoint written before this fix', async () => {
    define();
    const claude = fakeClaude(config);
    await firstRun(claude);
    editCheckpoint((boss) => {
      delete boss.sessionTotals;
    });
    let d = await resume(claude, 2);
    expectSpend(d, 2);
    await d.stopOrg(ORG);
    // Still known after the next checkpoint, which has totals for this session.
    d = await resume(claude, 3);
    expectSpend(d, 3);
    await d.stopOrg(ORG);
  });

  it('keeps what was counted when a resumed role has no USD left to start a query', async () => {
    define({ budget_usd: TURN.usd });
    const claude = fakeClaude(config);
    await firstRun(claude);
    let d = daemon(claude.query);
    await d.startOrg(ORG, undefined, { resume: true });
    // The runner answers with a zero-cost result of its own, no query started.
    await until(() => d.getOrg(ORG)!.agents.get('boss')!.mailbox.isClosed);
    await d.stopOrg(ORG);
    expect(claude.log.results).toBe(1);
    define({ budget_usd: 10 });
    d = await resume(claude, 2);
    expectSpend(d, 2);
    await d.stopOrg(ORG);
  });

  it('counts spend the restored checkpoint does not hold', async () => {
    // A hard kill leaves the checkpoint behind the transcript: here it holds
    // the first turn, while the transcript records two.
    define();
    const claude = fakeClaude(config);
    await firstRun(claude);
    const older = readFileSync(runtimeFile(), 'utf8');
    const d = await resume(claude, 2);
    await d.stopOrg(ORG);
    writeFileSync(runtimeFile(), older);
    const again = await resume(claude, 3);
    expectSpend(again, 3);
    await again.stopOrg(ORG);
  });

  it('counts the whole new total when the resume restored nothing', async () => {
    define();
    const claude = fakeClaude(config, { noCostState: true });
    await firstRun(claude);
    const d = await resume(claude, 2);
    expectSpend(d, 2);
    await d.stopOrg(ORG);
  });

  it('counts only the new turn after a process that was killed before recording', async () => {
    define();
    const claude = fakeClaude(config, { killedOn: 2 });
    await firstRun(claude);
    let d = await resume(claude, 2);
    await d.stopOrg(ORG);
    // The transcript still holds the first turn's totals: the third process
    // reports 2 turns while 2 are already counted.
    d = await resume(claude, 3);
    expectSpend(d, 3);
    await d.stopOrg(ORG);
  });

  it('counts a turn the org stop cut off once, tokens and cost', async () => {
    define();
    const claude = fakeClaude(config, { hangOn: 2 });
    await firstRun(claude);
    let d = daemon(claude.query);
    await d.startOrg(ORG, undefined, { resume: true });
    await until(() => claude.log.hung);
    await until(() => d.getOrg(ORG)!.agents.get('boss')!.policy.usage === 2 * TURN.tokens);
    await d.stopOrg(ORG);
    d = await resume(claude, 2);
    expectSpend(d, 3);
    await d.stopOrg(ORG);
  });

  it('counts each turn once when a crashed session is restarted, with the crashed turn', async () => {
    define();
    const claude = fakeClaude(config, { crashOn: 2 });
    const d = daemon(claude.query);
    await d.startOrg(ORG);
    await until(() => claude.log.results === 1);
    d.getOrg(ORG)!.agents.get('boss')!.mailbox.push('second');
    // The crashed turn is redelivered to the restarted process: three real turns.
    await until(() => claude.log.results === 2);
    await new Promise((r) => setTimeout(r, 20));
    expect(claude.log.resumes).toEqual([undefined, 'sid-1']);
    expectSpend(d, 3);
    await d.stopOrg(ORG);
  });

  it('counts each turn once for a task session the ledger resumes', async () => {
    define({ session_scope: 'task' });
    const claude = fakeClaude(config);
    let d = daemon(claude.query);
    await d.startOrg(ORG);
    await until(() => claude.log.results === 1);
    const mailbox = d.getOrg(ORG)!.agents.get('boss')!.mailbox;
    mailbox.push('[task:task-1] one');
    await until(() => claude.log.results === 2);
    mailbox.push('[task:task-2] two');
    await until(() => claude.log.results === 3);
    await d.stopOrg(ORG);
    // The checkpoint's session is task-2's: task-1's comes from the ledger. The
    // resume message goes to it first, as the session the role is in.
    d = await resume(claude, 4);
    d.getOrg(ORG)!.agents.get('boss')!.mailbox.push('[task:task-1] again');
    await until(() => claude.log.results === 5);
    await new Promise((r) => setTimeout(r, 20));
    expect(claude.log.resumes.at(-1)).toBe('sid-2');
    expectSpend(d, 5);
    await d.stopOrg(ORG);
  });
});
