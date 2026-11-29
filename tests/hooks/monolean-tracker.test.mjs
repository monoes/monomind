/**
 * Tests for .claude/helpers/monolean-tracker.cjs (UserPromptSubmit hook).
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TRACKER = path.resolve(__dirname, '../../.claude/helpers/monolean-tracker.cjs');

describe('monolean-tracker stdin', () => {
  let projectDir;
  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-tracker-'));
  });
  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it('exits on its own when stdin is left open', async () => {
    const child = spawn('node', [TRACKER], {
      cwd: projectDir,
      stdio: ['pipe', 'ignore', 'ignore'],
      env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir, HOME: projectDir },
    });
    const start = Date.now();
    const exited = await new Promise((resolve) => {
      const kill = setTimeout(() => {
        child.kill();
        resolve(false);
      }, 6000);
      child.on('exit', () => {
        clearTimeout(kill);
        resolve(true);
      });
    });
    expect(exited).toBe(true);
    expect(Date.now() - start).toBeLessThan(4500);
  }, 10000);
});
