/**
 * Tests for .claude/helpers/handlers/knowledge-gate.cjs (#900): the holdout
 * arm, the per-session record of injected excerpts, and the instruction files.
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const gate = require('../../.claude/helpers/handlers/knowledge-gate.cjs');

let cwd;
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-gate-'));
});
afterEach(() => {
  fs.rmSync(cwd, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('arm', () => {
  it('is on by default and off when the switch says so', () => {
    vi.stubEnv('MONOMIND_SECOND_BRAIN', '');
    expect(gate.arm({}, 's1')).toBe('on');
    vi.stubEnv('MONOMIND_SECOND_BRAIN', 'off');
    expect(gate.arm({}, 's1')).toBe('off');
  });

  it('holds out about the configured share of sessions, the same way each time', () => {
    vi.stubEnv('MONOMIND_SECOND_BRAIN', '');
    const ids = Array.from({ length: 1000 }, (_, i) => `session-${i}`);
    const off = ids.filter((id) => gate.arm({ holdout: 0.3 }, id) === 'off');
    expect(off.length).toBeGreaterThan(250);
    expect(off.length).toBeLessThan(350);
    expect(ids.filter((id) => gate.arm({ holdout: 0.3 }, id) === 'off')).toEqual(off);
    expect(gate.arm({ holdout: 1 }, 'x')).toBe('off');
    expect(gate.arm({ holdout: 0.3 }, undefined)).toBe('on');
  });
});

describe('arm, holding out prompts', () => {
  it('holds out about the share of prompts, the same prompt of a session the same way', () => {
    vi.stubEnv('MONOMIND_SECOND_BRAIN', '');
    const conf = { holdout: 0.3, holdoutBy: 'prompt' };
    const prompts = Array.from({ length: 1000 }, (_, i) => `how do I do thing number ${i}`);
    const off = prompts.filter((q) => gate.arm(conf, 'one-session', q) === 'off');
    expect(off.length).toBeGreaterThan(250);
    expect(off.length).toBeLessThan(350);
    expect(prompts.filter((q) => gate.arm(conf, 'one-session', q) === 'off')).toEqual(off);
    // One session sees both arms, and another session splits the prompts differently.
    const other = prompts.filter((q) => gate.arm(conf, 'another-session', q) === 'off');
    expect(other).not.toEqual(off);
  });

  it('works without a session id, and a share of 1 holds every prompt out', () => {
    vi.stubEnv('MONOMIND_SECOND_BRAIN', '');
    expect(gate.arm({ holdout: 1, holdoutBy: 'prompt' }, undefined, 'a prompt')).toBe('off');
    expect(gate.arm({ holdout: 0.5, holdoutBy: 'prompt' }, undefined, 'a prompt')).toMatch(
      /^o(n|ff)$/,
    );
  });

  it('keeps holding out by session unless asked otherwise', () => {
    vi.stubEnv('MONOMIND_SECOND_BRAIN', '');
    const sessions = Array.from({ length: 200 }, (_, i) => `s-${i}`);
    for (const id of sessions) {
      expect(gate.arm({ holdout: 0.5 }, id, 'first prompt')).toBe(
        gate.arm({ holdout: 0.5 }, id, 'second prompt'),
      );
    }
    expect(gate.arm({ holdout: 0.5, holdoutBy: 'session' }, 's-1', 'x')).toBe(
      gate.arm({ holdout: 0.5 }, 's-1', 'y'),
    );
  });

  it('is overridden by the environment switch', () => {
    vi.stubEnv('MONOMIND_SECOND_BRAIN', 'off');
    expect(gate.arm({ holdout: 0, holdoutBy: 'prompt' }, 's', 'q')).toBe('off');
  });
});

describe('fusedGate', () => {
  it('is off unless the config or the environment turns it on', () => {
    vi.stubEnv('MONOMIND_SECOND_BRAIN_FUSED_GATE', '');
    expect(gate.fusedGate({})).toBeUndefined();
    expect(gate.fusedGate(undefined)).toBeUndefined();
    expect(gate.fusedGate({ fusedGate: false })).toBeUndefined();
    expect(gate.fusedGate({ fusedGate: true })).toBe(true);
    expect(gate.fusedGate({ fusedGate: 0.8 })).toBe(0.8);
    expect(gate.fusedGate({ fusedGate: 'yes' })).toBeUndefined();
    expect(gate.fusedGate({ fusedGate: 0 })).toBeUndefined();
    expect(gate.fusedGate({ fusedGate: 2 })).toBeUndefined();
  });

  it('reads MONOMIND_SECOND_BRAIN_FUSED_GATE, which wins over the config', () => {
    vi.stubEnv('MONOMIND_SECOND_BRAIN_FUSED_GATE', '1');
    expect(gate.fusedGate({})).toBe(true);
    vi.stubEnv('MONOMIND_SECOND_BRAIN_FUSED_GATE', 'on');
    expect(gate.fusedGate({})).toBe(true);
    vi.stubEnv('MONOMIND_SECOND_BRAIN_FUSED_GATE', '0.75');
    expect(gate.fusedGate({})).toBe(0.75);
    vi.stubEnv('MONOMIND_SECOND_BRAIN_FUSED_GATE', 'off');
    expect(gate.fusedGate({ fusedGate: true })).toBeUndefined();
    vi.stubEnv('MONOMIND_SECOND_BRAIN_FUSED_GATE', 'nonsense');
    expect(gate.fusedGate({ fusedGate: 0.6 })).toBe(0.6);
  });
});

describe('keywordFallback', () => {
  it('is off by default and enabled only by MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK', () => {
    vi.stubEnv('MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK', '');
    expect(gate.keywordFallback()).toBe(false);
    vi.stubEnv('MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK', '0');
    expect(gate.keywordFallback()).toBe(false);
    vi.stubEnv('MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK', 'off');
    expect(gate.keywordFallback()).toBe(false);
    vi.stubEnv('MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK', 'false');
    expect(gate.keywordFallback()).toBe(false);
    vi.stubEnv('MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK', 'yes');
    expect(gate.keywordFallback()).toBe(false);
    vi.stubEnv('MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK', '1');
    expect(gate.keywordFallback()).toBe(true);
    vi.stubEnv('MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK', 'ON');
    expect(gate.keywordFallback()).toBe(true);
    vi.stubEnv('MONOMIND_SECOND_BRAIN_KEYWORD_FALLBACK', ' true ');
    expect(gate.keywordFallback()).toBe(true);
  });
});

describe('semanticUnavailableNotice, noDashboardNotice, and hasIngestedDocuments', () => {
  it('returns a setup notice only when semantic search could not run', () => {
    expect(gate.semanticUnavailableNotice({ method: 'semantic' })).toBeNull();
    expect(
      gate.semanticUnavailableNotice({
        method: 'keyword-fallback',
        fallbackReason: 'no-semantic-matches',
      }),
    ).toBeNull();
    expect(
      gate.semanticUnavailableNotice({ method: 'keyword', fallbackReason: 'no-embedding-model' }),
    ).toMatchObject({ key: 'sb-no-embeddings', skipReason: 'no-embedding-model' });
    expect(gate.semanticUnavailableNotice({ method: 'keyword' })).toMatchObject({
      key: 'sb-no-embeddings',
      skipReason: 'no-embedding-model',
    });
    expect(
      gate.semanticUnavailableNotice({
        method: 'keyword-fallback',
        fallbackReason: 'other-model-vectors',
      }),
    ).toMatchObject({ key: 'sb-other-model-vectors', skipReason: 'other-model-vectors' });
    expect(
      gate.semanticUnavailableNotice({
        method: 'keyword-fallback',
        fallbackReason: 'embedding-failed',
      }),
    ).toMatchObject({ key: 'sb-embedding-failed', skipReason: 'embedding-failed' });
  });

  it('returns a no-dashboard setup notice only for missing/unreachable dashboard skip reasons', () => {
    for (const reason of ['unpaired', 'dead-pid', 'unreachable', 'unverified']) {
      const notice = gate.noDashboardNotice(reason);
      expect(notice, reason).toMatchObject({ key: 'sb-no-dashboard' });
      expect(notice.message, reason).toContain('monomind ui');
      expect(notice.message, reason).toContain('monomind download-embeddings');
    }
    for (const reason of ['timeout', 'auth', 'http-500', 'not-loopback', null, undefined]) {
      expect(gate.noDashboardNotice(reason), String(reason)).toBeNull();
    }
  });

  it('detects live ingested documents in doc-metadata.jsonl', () => {
    const kdir = path.join(cwd, '.monomind', 'knowledge');
    fs.mkdirSync(kdir, { recursive: true });
    expect(gate.hasIngestedDocuments(kdir)).toBe(false);

    const meta = path.join(kdir, 'doc-metadata.jsonl');
    fs.writeFileSync(meta, '\n');
    expect(gate.hasIngestedDocuments(kdir)).toBe(false);

    fs.writeFileSync(
      meta,
      `${JSON.stringify({ filePath: '/p/a.md', scope: 'shared', chunkCount: 2 })}\n`,
    );
    expect(gate.hasIngestedDocuments(kdir)).toBe(true);

    // Removal tombstone supersedes the earlier entry.
    fs.appendFileSync(
      meta,
      `${JSON.stringify({ filePath: '/p/a.md', scope: 'shared', chunkCount: -1 })}\n`,
    );
    expect(gate.hasIngestedDocuments(kdir)).toBe(false);
  });
});

describe('unseen and remember', () => {
  const hits = (...keys) => keys.map((key) => ({ key }));

  it('drops excerpts already injected in the session, and only there', () => {
    gate.remember(cwd, 's1', hits('a'));
    expect(gate.unseen(cwd, 's1', hits('a', 'b'))).toEqual(hits('b'));
    expect(gate.unseen(cwd, 's2', hits('a', 'b'))).toEqual(hits('a', 'b'));
    expect(gate.unseen(cwd, undefined, hits('a'))).toEqual(hits('a'));
  });

  it('keeps a bounded record', () => {
    for (let i = 0; i < 25; i++) gate.remember(cwd, `s${i}`, hits('a'));
    gate.remember(cwd, 's24', hits(...Array.from({ length: 250 }, (_, i) => `k${i}`)));
    const seen = JSON.parse(
      fs.readFileSync(path.join(cwd, '.monomind', 'metrics', 'second-brain-seen.json'), 'utf8'),
    );
    expect(Object.keys(seen)).toHaveLength(20);
    expect(seen.s0).toBeUndefined();
    expect(seen.s24).toHaveLength(200);
  });
});

describe('fromInstructionFile', () => {
  it('names CLAUDE.md and CLAUDE.local.md only', () => {
    const at = (filePath) => gate.fromInstructionFile({ metadata: { filePath } });
    expect(at('/p/CLAUDE.md')).toBe(true);
    expect(at('/p/sub/CLAUDE.local.md')).toBe(true);
    expect(at('/p/doc/CLAUDE.md.bak')).toBe(false);
    expect(at('/p/README.md')).toBe(false);
    expect(gate.fromInstructionFile({ metadata: {} })).toBe(false);
  });
});
