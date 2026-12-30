// ORG-11: async completion evidence verification & org-stop AbortSignal
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { OrgToolDef } from '../../src/orgrt/agent-runner.js';
import { authorityMaskAvailability } from '../../src/orgrt/authority-mask.js';
import { roleVerifyOptions } from '../../src/orgrt/completion-evidence-role.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';

const masked = authorityMaskAvailability().available;

function initGitRepo(dir: string): string {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

describe('ORG-11: async completion evidence verification', () => {
  let testRoot: string;

  beforeEach(() => {
    testRoot = mkdtempSync(join(tmpdir(), 'orgrt-async-verify-'));
    mkdirSync(join(testRoot, '.monomind', 'orgs'), { recursive: true });
  });

  afterEach(() => {
    rmSync(testRoot, { recursive: true, force: true });
  });

  function setupTwoRoleOrg(orgName: string, stopWaitMs = 500) {
    const head = initGitRepo(testRoot);
    const def = OrgDefSchema.parse({
      name: orgName,
      roles: [
        { id: 'worker-1', type: 'boss' },
        { id: 'worker-2', reports_to: 'worker-1' },
      ],
      run_config: {
        idle_minutes: 0,
        completion_evidence: true,
        completion_evidence_verify: true,
      },
    });
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${orgName}.json`), JSON.stringify(def));

    const toolsByRole = new Map<string, Map<string, OrgToolDef>>();
    const runner = {
      run: async function* (args: any) {
        const match = /agent "([^"]+)"/.exec(args.systemPrompt ?? '');
        const roleId = match?.[1] ?? 'unknown';
        toolsByRole.set(
          roleId,
          new Map((args.tools as OrgToolDef[]).map((t) => [t.name, t])),
        );
        for await (const _msg of args.prompt) {
          yield { type: 'result', session_id: `sess-${roleId}`, subtype: 'success' };
        }
      },
    };

    const daemon = new OrgDaemon(testRoot, {
      stopWaitMs,
      crossProcess: false,
      forward: false,
      runner: runner as any,
    });
    return { daemon, head, toolsByRole };
  }

  // reason: defaultRunner requires the host authority mask (bwrap or sandbox-exec)
  it.skipIf(!masked)(
    'does not block sibling role org_send/org_tasks while worker-1 runs a 2s verification check',
    async () => {
      const orgName = 'async-nonblock-org';
      const { daemon, head, toolsByRole } = setupTwoRoleOrg(orgName);
      const running = await daemon.startOrg(orgName);
      await daemon.deliver(orgName, 'worker-1', 'worker-2', 'wake', 'hello worker-2');

      await vi.waitFor(
        () => {
          expect(toolsByRole.has('worker-1')).toBe(true);
          expect(toolsByRole.has('worker-2')).toBe(true);
        },
        { timeout: 5000, interval: 10 },
      );

      const task = running.taskDag!.add('slow check task', 'worker-1');
      running.taskDag!.markRunning(task.id);

      const w1Done = toolsByRole.get('worker-1')!.get('org_task_done')!;
      const w2Send = toolsByRole.get('worker-2')!.get('org_send')!;
      const w2Tasks = toolsByRole.get('worker-2')!.get('org_tasks')!;

      // Arm a timer before starting worker-1's close so that a synchronous freeze
      // delays both the timer firing and worker-2's tool calls by ~2000ms.
      const triggerAt = Date.now();
      let worker2Finished = false;
      const worker2Promise = new Promise<{
        totalFromTriggerMs: number;
        callMs: number;
        sendText: string;
        tasksText: string;
      }>((resolve) => {
        setTimeout(async () => {
          const callStart = Date.now();
          const sendRes = await w2Send.handler({
            to: 'worker-1',
            subject: 'ping',
            message: 'still responsive',
          });
          const tasksRes = await w2Tasks.handler({});
          worker2Finished = true;
          resolve({
            totalFromTriggerMs: Date.now() - triggerAt,
            callMs: Date.now() - callStart,
            sendText: sendRes.text,
            tasksText: tasksRes.text,
          });
        }, 100);
      });

      const donePromise = w1Done.handler({
        taskId: task.id,
        result: 'finished',
        evidence: {
          headSha: head,
          checks: [{ command: 'sleep 2', exitCode: 0, output: '' }],
        },
      });

      const w2 = await worker2Promise;
      expect(worker2Finished).toBe(true);
      expect(w2.sendText).toContain('delivered');
      expect(w2.tasksText).toContain(task.id);
      // Must resolve promptly (timer was 100ms, calls themselves <200ms, total << 2000ms).
      expect(w2.callMs).toBeLessThan(200);
      expect(w2.totalFromTriggerMs).toBeLessThan(500);

      const doneRes = JSON.parse((await donePromise).text);
      expect(doneRes.done).toBe(task.id);
      await daemon.stopOrg(orgName);
    },
  );

  // reason: defaultRunner requires the host authority mask (bwrap or sandbox-exec)
  it.skipIf(!masked)(
    'stopOrg aborts an in-flight evidence check within stopWaitMs',
    async () => {
      const orgName = 'async-abort-org';
      const stopWaitMs = 500;
      const { daemon, head, toolsByRole } = setupTwoRoleOrg(orgName, stopWaitMs);
      const running = await daemon.startOrg(orgName);
      await daemon.deliver(orgName, 'worker-1', 'worker-2', 'wake', 'hello');

      await vi.waitFor(() => expect(toolsByRole.has('worker-1')).toBe(true), {
        timeout: 5000,
        interval: 10,
      });

      const task = running.taskDag!.add('very slow check task', 'worker-1');
      running.taskDag!.markRunning(task.id);
      const w1Done = toolsByRole.get('worker-1')!.get('org_task_done')!;

      const donePromise = w1Done.handler({
        taskId: task.id,
        result: 'finished',
        evidence: {
          headSha: head,
          checks: [{ command: 'sleep 20', exitCode: 0, output: '' }],
        },
      });

      // Let the child spawn before stopping the org.
      await new Promise((r) => setTimeout(r, 150));

      const stopStart = Date.now();
      await daemon.stopOrg(orgName);
      const stopElapsed = Date.now() - stopStart;

      expect(stopElapsed).toBeLessThan(stopWaitMs + 500);
      const doneRes = JSON.parse((await donePromise).text);
      expect(doneRes.error).toMatch(/abort|stopping/i);
      // An abort due to stopOrg must not fail or escalate the task's evidence attempts.
      expect(running.taskDag!.get(task.id)?.status).not.toBe('failed');
    },
  );

  // reason: defaultRunner requires the host authority mask (bwrap or sandbox-exec)
  it.skipIf(!masked)(
    'serializes concurrent evidence checks per working directory so concurrent closes pass',
    async () => {
      const orgName = 'async-serial-cwd-org';
      const { daemon, head, toolsByRole } = setupTwoRoleOrg(orgName);
      const running = await daemon.startOrg(orgName);
      await daemon.deliver(orgName, 'worker-1', 'worker-2', 'wake', 'hello');

      await vi.waitFor(
        () => {
          expect(toolsByRole.has('worker-1')).toBe(true);
          expect(toolsByRole.has('worker-2')).toBe(true);
        },
        { timeout: 5000, interval: 10 },
      );

      const t1 = running.taskDag!.add('concurrent close 1', 'worker-1');
      const t2 = running.taskDag!.add('concurrent close 2', 'worker-2');
      running.taskDag!.markRunning(t1.id);
      running.taskDag!.markRunning(t2.id);

      const w1Done = toolsByRole.get('worker-1')!.get('org_task_done')!;
      const w2Done = toolsByRole.get('worker-2')!.get('org_task_done')!;

      const lockCmd = 'mkdir build.lock && sleep 1 && rmdir build.lock';
      const [r1, r2] = await Promise.all([
        w1Done.handler({
          taskId: t1.id,
          result: 'done 1',
          evidence: { headSha: head, checks: [{ command: lockCmd, exitCode: 0, output: '' }] },
        }),
        w2Done.handler({
          taskId: t2.id,
          result: 'done 2',
          evidence: { headSha: head, checks: [{ command: lockCmd, exitCode: 0, output: '' }] },
        }),
      ]);

      expect(JSON.parse(r1.text).done).toBe(t1.id);
      expect(JSON.parse(r2.text).done).toBe(t2.id);
      await daemon.stopOrg(orgName);
    },
  );

  // reason: defaultRunner requires the host authority mask (bwrap or sandbox-exec)
  it.skipIf(!masked)(
    'kills a running evidence check process group when the daemon exits on uncaughtException',
    async () => {
      const orgName = 'async-uncaught-kill-org';
      const { daemon, head } = setupTwoRoleOrg(orgName);
      const running = await daemon.startOrg(orgName);
      const verifyOpts = roleVerifyOptions({
        running,
        org: orgName,
        root: testRoot,
        roleId: 'worker-1',
        cwd: testRoot,
      });
      await daemon.stopOrg(orgName);

      const here = dirname(fileURLToPath(import.meta.url));
      const tsxBin = resolve(here, '../../node_modules/.bin/tsx');
      const verifyUrl = pathToFileURL(
        resolve(here, '../../src/orgrt/completion-evidence-verify.ts'),
      ).href;
      const pidFile = join(testRoot, 'check.pid');
      const scriptPath = join(testRoot, 'uncaught-daemon.mts');
      writeFileSync(
        scriptPath,
        [
          `import { existsSync, readFileSync } from 'node:fs';`,
          `import { verifyTaskEvidenceCommands } from ${JSON.stringify(verifyUrl)};`,
          `process.on('uncaughtException', () => process.exit(1));`,
          `const mask = JSON.parse(process.env.TEST_MASK!);`,
          `void verifyTaskEvidenceCommands(`,
          `  { headSha: ${JSON.stringify(head)}, checks: [{ command: 'echo $$ > check.pid && sleep 30', exitCode: 0, output: '' }] },`,
          `  ${JSON.stringify(testRoot)},`,
          `  { mask, timeoutMs: 30_000 },`,
          `);`,
          `const poll = setInterval(() => {`,
          `  if (existsSync(${JSON.stringify(pidFile)}) && readFileSync(${JSON.stringify(pidFile)}, 'utf8').trim()) {`,
          `    clearInterval(poll);`,
          `    setTimeout(() => { throw new Error('simulated uncaughtException'); }, 30);`,
          `  }`,
          `}, 20);`,
        ].join('\n'),
      );

      let checkPid: number | undefined;
      try {
        const child = spawn(tsxBin, [scriptPath], {
          cwd: testRoot,
          env: { ...process.env, TEST_MASK: JSON.stringify(verifyOpts.mask) },
          stdio: 'pipe',
        });
        const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            rejectExit(new Error('child daemon timed out'));
          }, 15_000);
          child.once('exit', (code) => {
            clearTimeout(timer);
            resolveExit(code);
          });
          child.once('error', (err) => {
            clearTimeout(timer);
            rejectExit(err);
          });
        });
        expect(exitCode).toBe(1);
        expect(existsSync(pidFile)).toBe(true);
        checkPid = Number(readFileSync(pidFile, 'utf8').trim());
        expect(Number.isInteger(checkPid) && checkPid > 0).toBe(true);

        // Give the OS a brief beat to reap after SIGKILL.
        await new Promise((r) => setTimeout(r, 100));
        const isAlive = (pid: number): boolean => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        };
        expect(isAlive(checkPid)).toBe(false);
      } finally {
        if (checkPid) {
          try {
            process.kill(-checkPid, 'SIGKILL');
          } catch {
            /* already dead */
          }
          try {
            process.kill(checkPid, 'SIGKILL');
          } catch {
            /* already dead */
          }
        }
      }
    },
  );
});
