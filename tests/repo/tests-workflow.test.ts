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
  const { doc } = loadWorkflow('tests.yml');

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
});
