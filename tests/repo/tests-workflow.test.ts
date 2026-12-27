/**
 * Guards on `.github/workflows/tests.yml` (and companion CI workflows).
 *
 * Keeps push-to-main runs isolated per commit SHA so a newer push never
 * cancels the Tests run of a commit being released, and allows manual
 * dispatch when a push fails to trigger a run.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKFLOWS_DIR = join(REPO_ROOT, '.github', 'workflows');

interface WorkflowDoc {
  name: string;
  on: Record<string, unknown>;
  concurrency?: {
    group?: string;
    'cancel-in-progress'?: boolean | string;
  };
  jobs: Record<
    string,
    {
      name?: string;
      needs?: string | string[];
      if?: string;
      'runs-on'?: string;
      steps?: Array<{ name?: string; if?: string; run?: string; uses?: string }>;
    }
  >;
}

const loadWorkflow = (file: string): { raw: string; doc: WorkflowDoc } => {
  const raw = readFileSync(join(WORKFLOWS_DIR, file), 'utf8');
  return { raw, doc: parse(raw) as WorkflowDoc };
};

describe('tests.yml workflow', () => {
  const { raw, doc } = loadWorkflow('tests.yml');

  it('isolates concurrency per SHA on push/dispatch and cancels only pull requests', () => {
    expect(doc.concurrency?.group).toBe(
      "tests-${{ github.event_name == 'pull_request' && github.ref || github.sha }}",
    );
    expect(doc.concurrency?.['cancel-in-progress']).toBe(
      "${{ github.event_name == 'pull_request' }}",
    );
  });

  it('supports manual workflow_dispatch runs', () => {
    expect(doc.on).toHaveProperty('workflow_dispatch');
  });

  it('has no unused changes job or needs.changes conditions', () => {
    expect(doc.jobs).not.toHaveProperty('changes');
    expect(raw).not.toContain('needs.changes');
    for (const [id, job] of Object.entries(doc.jobs)) {
      const needs = Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [];
      expect(needs, `job ${id}`).not.toContain('changes');
    }
  });

  it('keeps the non-changes half of every compound condition', () => {
    const stepIf = (jobId: string, stepName: string) =>
      doc.jobs[jobId]?.steps?.find((s) => s.name === stepName)?.if;

    expect(stepIf('root', 'Save embedding model cache')).toBe(
      "steps.model-cache.outputs.cache-hit != 'true'",
    );
    expect(stepIf('cli-shards', 'Save embedding model cache')).toBe(
      "steps.model-cache.outputs.cache-hit != 'true'",
    );
    expect(stepIf('windows', 'Build ${{ matrix.name }} on cmd.exe')).toBe("matrix.build != 'skip'");
    expect(stepIf('windows', 'Run ${{ matrix.name }} tests')).toBe("matrix.test != 'skip'");
    expect(stepIf('packages', 'Build ${{ matrix.name }}')).toBe("matrix.build != 'skip'");
    expect(stepIf('packages', 'Install coverage provider for ${{ matrix.name }}')).toBe(
      'matrix.coverage == true',
    );
    expect(stepIf('packages', 'Upload ${{ matrix.name }} coverage report')).toBe(
      'matrix.coverage == true && always()',
    );
    expect(doc.jobs['macos-mask-retry']?.needs).toBe('macos-mask');
    expect(doc.jobs['macos-mask-retry']?.if).toBe(
      "${{ always() && needs.macos-mask.outputs.ok != 'true' }}",
    );
  });
});
