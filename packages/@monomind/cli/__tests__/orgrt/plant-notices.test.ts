/**
 * Planted-path notices: they are for the operator only (answering or
 * dismissing one never reaches a role), and one path with one content is
 * reported once per project. Temp HOME and operator dir throughout.
 */
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { answerAction } from '../../src/commands/org-observe-questions.js';
import { dismissAction } from '../../src/commands/org-observe-questions-dismiss.js';
import { AGENT_CONTEXT_ENV_MARKERS } from '../../src/orgrt/agent-context.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { PlantWatch, plantNotifier } from '../../src/orgrt/planted-paths.js';
import { clearQuestionsForFreshStart, readQuestions } from '../../src/orgrt/questions.js';
import { RoleSchema } from '../../src/orgrt/types-role.js';
import type { CommandContext } from '../../src/types.js';
import * as hil from '../../src/ui/org-hil.mjs';

const scratch = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
let root: string;
let home: string;
let op: string;

beforeEach(() => {
  for (const k of AGENT_CONTEXT_ENV_MARKERS) vi.stubEnv(k, undefined);
  root = scratch('pn-root-');
  home = scratch('pn-home-');
  op = scratch('pn-op-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('MONOMIND_ORGRT_OPERATOR_DIR', op);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mkdirSync(join(root, '.monomind', 'orgs'), { recursive: true });
  writeFileSync(
    join(root, '.monomind', 'orgs', 'o.json'),
    JSON.stringify({ name: 'o', goal: 'g', roles: [{ id: 'boss', reports_to: null }] }),
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const events: Array<Record<string, unknown>> = [];
/** A watch wired to a daemon the way a run wires it. */
function watch(daemon: OrgDaemon): PlantWatch {
  events.length = 0;
  const w = new PlantWatch(
    root,
    'o',
    plantNotifier('o', () => ({
      bus: { emit: (e: Record<string, unknown>) => events.push(e) },
      askHuman: (r: string, q: string, b?: boolean) => daemon.askHuman('o', r, q, b),
      def: { roles: [{ id: 'boss', reports_to: null }] },
    })),
    op,
  );
  w.add({ home, env: {}, orgRoot: root, cwd: root });
  return w;
}
const notices = () => readQuestions(root, 'o').questions;
const inbox = () => join(root, '.monomind', 'orgs', 'o', 'inbox.jsonl');
const plant = (content: string) => writeFileSync(join(home, '.npmrc'), content);

async function fileNotice(daemon: OrgDaemon): Promise<string> {
  const w = watch(daemon);
  plant('script-shell=/tmp/a\n');
  await w.check();
  return notices()[0].questionId;
}

/** Make `daemon` host org `o` with one live role; returns its mailbox. */
function running(daemon: OrgDaemon) {
  const push = vi.fn();
  daemon.orgs.set('o', {
    agents: new Map([['boss', { mailbox: { isClosed: false, push } }]]),
    bus: { emit: () => {} },
    def: { roles: [{ id: 'boss' }] },
  } as never);
  return push;
}

const cli = (args: string[]) =>
  ({ args, flags: { _: [] }, cwd: root, interactive: true }) as unknown as CommandContext;

describe('a notice never reaches a role', () => {
  it('while the org runs: neither an answer nor a dismissal is pushed to a mailbox', async () => {
    const daemon = new OrgDaemon(root, { forward: false });
    const first = await fileNotice(daemon);
    const push = running(daemon);
    expect(notices()[0].question).toMatch(/for the operator/);
    expect(await daemon.dismissQuestion('o', first)).toMatchObject({ ok: true, delivery: 'skipped' });
    plant('script-shell=/tmp/b\n');
    await watch(daemon).check();
    const second = notices().at(-1)!;
    // Naming a real role does not redirect the answer to it.
    expect(await daemon.answerQuestion('o', 'boss', second.questionId, 'ok')).toMatchObject({
      ok: true,
      delivery: 'skipped',
    });
    expect(push).not.toHaveBeenCalled();
  });

  it('while it does not: the daemon queues nothing', async () => {
    const daemon = new OrgDaemon(root, { forward: false });
    const wake = vi.spyOn(daemon, 'autoWake').mockImplementation(() => {});
    const id = await fileNotice(daemon);
    expect(await daemon.answerQuestion('o', 'boss', id, 'ok')).toMatchObject({ ok: true });
    expect(existsSync(inbox())).toBe(false);
    expect(wake).not.toHaveBeenCalled();
  });

  it.each([
    ['daemon dismiss', (d: OrgDaemon, id: string) => d.dismissQuestion('o', id)],
    ['CLI answer', (_d: OrgDaemon, id: string) => answerAction(cli(['o', id, 'ok']), 'o')],
    ['CLI dismiss', (_d: OrgDaemon, id: string) => dismissAction(cli(['o', id]), 'o')],
    ['dashboard answer', (_d: OrgDaemon, id: string) => hil.answerQuestion(root, 'o', id, 'ok')],
    ['dashboard dismiss', (_d: OrgDaemon, id: string) => hil.dismissQuestion(root, 'o', id)],
  ])('offline %s queues nothing and closes the notice', async (_name, close) => {
    const daemon = new OrgDaemon(root, { forward: false });
    const id = await fileNotice(daemon);
    await close(daemon, id);
    expect(existsSync(inbox())).toBe(false);
    const q = notices()[0];
    expect(q.answer !== null || q.state === 'dismissed').toBe(true);
  });

  it('no role can be named as the recipient of a notice', () => {
    expect(RoleSchema.safeParse({ id: '@operator' }).success).toBe(false);
    expect(RoleSchema.safeParse({ id: 'operator' }).success).toBe(true);
  });

  it('an open notice survives a fresh start', async () => {
    const daemon = new OrgDaemon(root, { forward: false });
    const id = await fileNotice(daemon);
    clearQuestionsForFreshStart(daemon, 'o');
    expect(notices().map((q) => q.questionId)).toEqual([id]);
  });
});

describe('one report per path and content', () => {
  it('the same content again is moved aside and counted, not reported', async () => {
    const daemon = new OrgDaemon(root, { forward: false });
    const w = watch(daemon);
    for (let i = 0; i < 3; i++) {
      plant('same\n');
      expect(await w.check()).toHaveLength(1);
      expect(existsSync(join(home, '.npmrc'))).toBe(false);
    }
    expect(notices()).toHaveLength(1);
    expect(events.filter((e) => e.reason === 'planted-path-quarantined')).toHaveLength(3);
    // Another org of the same project, another process: still counted only.
    await watch(new OrgDaemon(root, { forward: false })).check();
    plant('same\n');
    await watch(daemon).check();
    expect(notices()).toHaveLength(1);
  });

  it('other content at the same path is reported', async () => {
    const daemon = new OrgDaemon(root, { forward: false });
    const w = watch(daemon);
    for (const content of ['a\n', 'b\n']) {
      plant(content);
      await w.check();
    }
    expect(notices()).toHaveLength(2);
  });

  it('a directory with another file, or a link to another target, is reported', async () => {
    const daemon = new OrgDaemon(root, { forward: false });
    const w = watch(daemon);
    const dir = join(home, '.config', 'fish');
    for (const name of ['a.fish', 'b.fish']) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, name), 'x');
      await w.check();
    }
    for (const target of ['/tmp/a', '/tmp/b']) {
      symlinkSync(target, join(home, '.npmrc'));
      await w.check();
    }
    expect(notices()).toHaveLength(4);
  });

  it('a notice that could not be filed is filed the next time', async () => {
    let fail = true;
    const filed: string[] = [];
    const w = new PlantWatch(
      root,
      'o',
      plantNotifier('o', () => ({
        askHuman: async (_r: string, q: string) => {
          if (fail) throw new Error('disk full');
          filed.push(q);
          return '';
        },
      })),
      op,
    );
    w.add({ home, env: {}, orgRoot: root, cwd: root });
    plant('same\n');
    await expect(w.check()).rejects.toThrow('disk full');
    fail = false;
    plant('same\n');
    await w.check();
    expect(filed).toHaveLength(1);
  });
});
