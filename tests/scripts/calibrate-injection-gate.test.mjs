/**
 * scripts/calibrate-injection-gate.mjs (#900): the floor the rule picks and the
 * precision, recall and abstention it gives, on made-up per-prompt evidence.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  calibrate,
  fusedScore,
  metricsAt,
  scoreHits,
} from '../../scripts/calibrate-injection-gate.mjs';

const SCRIPT = fileURLToPath(
  new URL('../../scripts/calibrate-injection-gate.mjs', import.meta.url),
);

/** A prompt as the injection gate's report lists it, with one document hit. */
const prompt = (id, kind, split, hit, relevant = []) => ({
  id,
  kind,
  split,
  relevant,
  evidence: {
    semantic: hit
      ? [
          {
            doc: hit.doc ?? 'a',
            surface: 'document',
            cosine: hit.cosine,
            coverage: hit.coverage ?? 0,
            score: 0,
          },
        ]
      : [],
  },
});

const PROMPTS = [
  prompt('a1', 'answerable', 'dev', { cosine: 0.9, coverage: 0.9 }, ['a']), // 0.9
  prompt('a2', 'answerable', 'dev', { cosine: 0.8, coverage: 0.8 }, ['a']), // 0.8
  prompt('a3', 'answerable', 'dev', { cosine: 0.6, coverage: 0.5 }, ['a']), // 0.56
  prompt('a4', 'answerable', 'dev', { cosine: 0.9, coverage: 0.9, doc: 'b' }, ['a']), // wrong doc
  prompt('a5', 'answerable', 'test', { cosine: 0.85, coverage: 0.85 }, ['a']), // 0.85
  prompt('a6', 'answerable', 'test', { cosine: 0.5, coverage: 0.4 }, ['a']), // 0.46
  prompt('n1', 'near-miss', 'dev', { cosine: 0.7, coverage: 0.75 }, []), // 0.72
  prompt('n2', 'near-miss', 'dev', { cosine: 0.6, coverage: 0.3 }, []), // 0.48
  prompt('n3', 'near-miss', 'test', { cosine: 0.82, coverage: 0.8 }, []), // 0.812
  prompt('u1', 'unanswerable', 'dev', null),
  prompt('u2', 'unanswerable', 'test', null),
];

describe('fusedScore and scoreHits', () => {
  it('is 0.6 x cosine + 0.4 x coverage, with an assumed cosine for a hit without one', () => {
    expect(fusedScore({ cosine: 0.7, coverage: 0.5 })).toBeCloseTo(0.62, 10);
    expect(fusedScore({ coverage: 0.5 })).toBeCloseTo(0.5, 10);
  });

  it('scores the document hits of the semantic path, first hit first', () => {
    const scored = scoreHits(PROMPTS[0], 'fused');
    expect(scored).toHaveLength(1);
    expect(scored[0].score).toBeCloseTo(0.9, 10);
    expect(scoreHits(PROMPTS[0], 'cosine')[0].score).toBe(0.9);
    expect(scoreHits(PROMPTS[9], 'fused')).toEqual([]);
  });
});

describe('calibrate', () => {
  it('picks the lowest value, rounded up to 0.01, that no dev question without an answer reached', () => {
    // The best dev negative scores 0.72 (0.6 x 0.7 + 0.4 x 0.75): the floor is 0.73.
    expect(calibrate(PROMPTS, 'fused').floor).toBeCloseTo(0.73, 10);
    // Cosine: the best dev negative is 0.7, so 0.71.
    expect(calibrate(PROMPTS, 'cosine').floor).toBeCloseTo(0.71, 10);
  });

  it('lifts the floor above a score that falls exactly on the grid', () => {
    const exact = [
      prompt('n', 'near-miss', 'dev', { cosine: 0.8, coverage: 0.8 }),
      prompt('a', 'answerable', 'dev', { cosine: 0.9, coverage: 0.9 }, ['a']),
    ];
    expect(calibrate(exact, 'fused').floor).toBeCloseTo(0.81, 10);
  });

  it('does not look at the test split', () => {
    const noTestNegatives = PROMPTS.filter((p) => !(p.split === 'test' && p.kind !== 'answerable'));
    expect(calibrate(noTestNegatives, 'fused').floor).toBe(calibrate(PROMPTS, 'fused').floor);
  });

  it('has nothing to calibrate without a dev negative that found a hit', () => {
    expect(
      calibrate(
        PROMPTS.filter((p) => p.kind === 'answerable'),
        'fused',
      ).floor,
    ).toBe(0);
  });
});

describe('metricsAt', () => {
  it('counts right, wrong and false injections, and the three rates', () => {
    const dev = metricsAt(PROMPTS, 'fused', 0.73, 'dev');
    // Injected: a1, a2 (right) and a4 (wrong document); no negative.
    expect(dev).toMatchObject({
      split: 'dev',
      prompts: 7,
      answerable: 4,
      negatives: 3,
      injected: 3,
      right: 2,
      wrong: 1,
      falseInjections: 0,
    });
    expect(dev.precision).toBeCloseTo(2 / 3, 10);
    expect(dev.recall).toBeCloseTo(2 / 4, 10);
    expect(dev.abstention).toBe(1);
  });

  it('reports the test split and the whole set', () => {
    const test = metricsAt(PROMPTS, 'fused', 0.73, 'test');
    // a5 right, n3 (near miss, 0.812) injected.
    expect(test).toMatchObject({ injected: 2, right: 1, falseInjections: 1, negatives: 2 });
    expect(test.abstention).toBeCloseTo(1 / 2, 10);
    expect(metricsAt(PROMPTS, 'fused', 0.73, 'all').prompts).toBe(PROMPTS.length);
  });

  it('has no precision when nothing is injected', () => {
    expect(metricsAt(PROMPTS, 'fused', 2, 'all').precision).toBeNull();
  });
});

describe('the command', () => {
  it('prints the floor and its metrics from a saved report, and the same as JSON', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calibrate-'));
    try {
      const file = path.join(dir, 'injection.json');
      fs.writeFileSync(file, JSON.stringify({ realModel: true, prompts: PROMPTS }));
      const text = execFileSync(process.execPath, [SCRIPT, '--from', file], { encoding: 'utf8' });
      expect(text).toContain('floor 0.73');
      const json = JSON.parse(
        execFileSync(process.execPath, [SCRIPT, '--from', file, '--json'], { encoding: 'utf8' }),
      );
      expect(json.fused.floor).toBeCloseTo(0.73, 10);
      expect(json.fused.dev.right).toBe(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a report made with the stand-in embedder', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calibrate-'));
    try {
      const file = path.join(dir, 'injection.json');
      fs.writeFileSync(file, JSON.stringify({ realModel: false, prompts: PROMPTS }));
      expect(() =>
        execFileSync(process.execPath, [SCRIPT, '--from', file], {
          encoding: 'utf8',
          stdio: 'pipe',
        }),
      ).toThrow(/stand-in/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
