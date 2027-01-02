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
  });

  it('does not include macOS runner jobs that can stall main pushes', () => {
    expect(doc.jobs).not.toHaveProperty('macos-mask');
    expect(doc.jobs).not.toHaveProperty('macos-mask-retry');
    for (const [id, job] of Object.entries(doc.jobs)) {
      expect(job['runs-on'] ?? '', `job ${id}`).not.toMatch(/^macos/);
    }
  });

  it('runs typecheck and root tests before the version-bump check, which still fails the job', () => {
    const steps = doc.jobs.root?.steps ?? [];
    const idx = (name: string) => steps.findIndex((s) => s.name === name);
    const versionIdx = idx('Check publish versions and workspace pins');
    expect(versionIdx).toBeGreaterThan(-1);
    expect(idx('Typecheck')).toBeGreaterThan(-1);
    expect(idx('Run root tests')).toBeGreaterThan(-1);
    expect(idx('Run semantic eval assertions')).toBeGreaterThan(-1);
    expect(versionIdx).toBeGreaterThan(idx('Typecheck'));
    expect(versionIdx).toBeGreaterThan(idx('Run root tests'));
    expect(versionIdx).toBeGreaterThan(idx('Run semantic eval assertions'));
    const versionStep = steps[versionIdx] as {
      'continue-on-error'?: unknown;
      run?: string;
      env?: Record<string, string>;
    };
    const rootTestsStep = steps[idx('Run root tests')] as {
      env?: Record<string, string>;
    };
    expect(rootTestsStep.env?.MONOMIND_ALLOW_STALE_PACKAGES).toBe('1');
    expect(versionStep.run).toContain('check:versions');
    expect(versionStep['continue-on-error']).toBeUndefined();
    expect(versionStep.env?.MONOMIND_ALLOW_STALE_PACKAGES).toBeUndefined();
  });
});

describe('macos-seatbelt.yml workflow', () => {
  it('runs the macOS Seatbelt tests on macos-15 with widened path filters, workflow_dispatch, and workspace build', () => {
    const { raw, doc } = loadWorkflow('macos-seatbelt.yml');
    const expectedPaths = [
      'packages/@monomind/cli/src/**',
      'packages/@monomind/cli/__tests__/orgrt/*seatbelt*.test.ts',
      'packages/@monomind/cli/__tests__/orgrt/support/**',
      'packages/@monomind/cli/__tests__/setup/**',
      'packages/@monomind/cli/vitest.config.ts',
      'packages/@monomind/cli/package.json',
      'tests/setup/**',
      'pnpm-lock.yaml',
      '.github/workflows/macos-seatbelt.yml',
    ];

    expect(doc.on).toHaveProperty('workflow_dispatch');
    expect((doc.on.pull_request as { paths?: string[] } | undefined)?.paths).toEqual(expectedPaths);
    expect(
      (doc.on.push as { branches?: string[]; paths?: string[] } | undefined)?.branches,
    ).toEqual(['main']);
    expect((doc.on.push as { paths?: string[] } | undefined)?.paths).toEqual(expectedPaths);
    expect(doc.concurrency?.group).toBe(
      "macos-seatbelt-${{ github.event_name == 'pull_request' && github.ref || github.sha }}",
    );
    expect(doc.concurrency?.['cancel-in-progress']).toBe(
      "${{ github.event_name == 'pull_request' }}",
    );
    expect(raw).not.toContain('needs.changes');
    expect(Object.keys(doc.jobs)).toEqual(['macos-mask']);

    const job = doc.jobs['macos-mask'];
    expect(job['runs-on']).toBe('macos-15');
    const runs = (job.steps ?? []).map((s) => s.run ?? '').join('\n');
    expect(runs).toContain('pnpm --filter "@monoes/monomindcli^..." run build');
    expect(runs).toContain('__tests__/orgrt/authority-mask-seatbelt.test.ts');
    expect(runs).toContain('__tests__/orgrt/native-copies-seatbelt.test.ts');
  });
});
