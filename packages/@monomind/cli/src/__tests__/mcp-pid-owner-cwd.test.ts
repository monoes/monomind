import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { processCwd } from '../mcp-pid-owner.js';

describe('processCwd', () => {
  // reason: Windows offers neither procfs nor lsof.
  it.skipIf(process.platform === 'win32')(
    'reads the working directory of another process',
    async () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'monomind cwd é-')));
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        cwd: dir,
        stdio: 'ignore',
      });
      try {
        await new Promise((resolve, reject) => child.once('spawn', resolve).once('error', reject));
        expect(processCwd(child.pid as number)).toBe(dir);
      } finally {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGKILL');
        await exited;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
