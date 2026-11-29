// packages/@monomind/cli/__tests__/orgrt/session-state-atomic.test.ts
//
// The session ledger and the session-cap counters are rewritten on every turn.
// A write that dies half way (crash, full disk) must leave the previous file
// intact: their readers treat an unparsable file as empty, so a truncated
// ledger resumes every role cold and truncated counters reset the cap.
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';

const failWrites = { on: false };
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    // Simulates a write cut short: part of the data lands, then it throws.
    writeFileSync: (...args: Parameters<typeof real.writeFileSync>) => {
      if (!failWrites.on) return real.writeFileSync(...args);
      real.writeFileSync(args[0], String(args[1]).slice(0, 5));
      throw new Error('ENOSPC: simulated');
    },
  };
});

const { SessionLedger } = await import('../../src/orgrt/session-ledger.js');
const { loadCounters, saveCounters } = await import('../../src/orgrt/session-cap.js');

afterEach(() => {
  failWrites.on = false;
});

const rec = (sessionId: string) => ({
  role: 'boss',
  runtime: 'claude',
  taskKey: 't1',
  sessionId,
  cwd: '/w',
  promptHash: 'p',
});

describe('run-directory state survives a failed write', () => {
  it('session ledger keeps its previous content', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'ledger-atomic-o2-')), 'sessions.json');
    new SessionLedger(file).set(rec('s1'));
    const before = readFileSync(file, 'utf8');
    expect(JSON.parse(before).records).toHaveLength(1);

    failWrites.on = true;
    new SessionLedger(file).set(rec('s2'));
    failWrites.on = false;

    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(new SessionLedger(file).resumeFor({ ...rec('x'), promptHash: 'p' }).sessionId).toBe('s1');
  });

  it('session-cap counters keep their previous content', () => {
    const runDir = mkdtempSync(join(tmpdir(), 'cap-atomic-o2-'));
    const state = { ...loadCounters(runDir, 'boss', 'k'), generation: 3, stalled_rotations: 2 };
    saveCounters(runDir, 'boss', 'k', state);

    failWrites.on = true;
    saveCounters(runDir, 'boss', 'k', { ...state, generation: 4 });
    failWrites.on = false;

    expect(loadCounters(runDir, 'boss', 'k')).toMatchObject({ generation: 3, stalled_rotations: 2 });
  });
});
