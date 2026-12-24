import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { OrgDaemon } from '../../src/orgrt/daemon.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop() as string, { recursive: true, force: true });
});

function setupOrgWithRun(withCheckpoint: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'replay-guard-'));
  temps.push(root);
  const orgsDir = join(root, '.monomind', 'orgs');
  const runId = 'run-20261221120000-abcd';
  const orgDir = join(orgsDir, 'demo');
  const runDir = join(orgDir, runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(orgsDir, 'demo.json'),
    JSON.stringify({
      name: 'demo',
      goal: 'demo',
      roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
    }),
  );
  writeFileSync(
    join(runDir, 'bus.jsonl'),
    `${JSON.stringify({
      id: 'ev-1',
      ts: Date.now(),
      org: 'demo',
      run: runId,
      type: 'status',
      msg: 'hello',
    })}\n`,
  );
  const rtPath = join(orgDir, 'runtime.json');
  const initialRt = withCheckpoint
    ? {
        status: 'stopped',
        run: runId,
        checkpoint: { version: 2, run: runId, updated: Date.now(), roleState: {}, tasks: [] },
      }
    : undefined;
  if (initialRt) writeFileSync(rtPath, JSON.stringify(initialRt));
  return { root, runId, rtPath, initialRt };
}

describe('Finding 7: org replay preserves checkpoints by default and agy doc matches stdin protocol', () => {
  it('does not overwrite an existing checkpoint in runtime.json without overwriteCheckpoint', async () => {
    const { root, runId, rtPath, initialRt } = setupOrgWithRun(true);
    const daemon = new OrgDaemon(root, { forward: false });
    const replayed = await daemon.replayFrom('demo', runId);
    expect(replayed).not.toBeNull();
    const after = JSON.parse(readFileSync(rtPath, 'utf8'));
    expect(after).toEqual(initialRt);
  });

  it('overwrites runtime.json when overwriteCheckpoint is explicitly true', async () => {
    const { root, runId, rtPath } = setupOrgWithRun(true);
    const daemon = new OrgDaemon(root, { forward: false });
    const replayed = await daemon.replayFrom('demo', runId, { overwriteCheckpoint: true });
    expect(replayed).not.toBeNull();
    const after = JSON.parse(readFileSync(rtPath, 'utf8'));
    expect(after.run).toBe(replayed?.run);
  });

  it('persists replay state when no prior checkpoint exists in runtime.json', async () => {
    const { root, runId, rtPath } = setupOrgWithRun(false);
    const daemon = new OrgDaemon(root, { forward: false });
    const replayed = await daemon.replayFrom('demo', runId);
    expect(replayed).not.toBeNull();
    const after = JSON.parse(readFileSync(rtPath, 'utf8'));
    expect(after.run).toBe(replayed?.run);
  });

  it('doc/concepts/org-runtime.md documents agy --input-format stream-json stdin protocol and replay preservation', () => {
    const __dirname = dirname(fileURLToPath(import.meta.url));
    const doc = readFileSync(join(__dirname, '../../../../../doc/concepts/org-runtime.md'), 'utf8');
    expect(doc).not.toContain('agy -p "<prompt>" --output-format stream-json');
    expect(doc).toContain('agy --input-format stream-json --output-format stream-json');
    expect(doc).not.toContain('`org replay` currently overwrites it with an empty one');
  });
});
