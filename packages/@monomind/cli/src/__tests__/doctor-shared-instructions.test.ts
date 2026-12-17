import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkSharedInstructions,
  SHARED_INSTRUCTIONS_CHAR_CAP,
} from '../commands/doctor-project-checks.js';

describe('doctor: shared instructions cap', () => {
  it('warns when the file is over the cap the session-start hook cuts at', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'si-cap-'));
    try {
      mkdirSync(join(dir, '.agents'));
      const file = join(dir, '.agents', 'shared_instructions.md');
      writeFileSync(file, 'x'.repeat(SHARED_INSTRUCTIONS_CHAR_CAP));
      expect((await checkSharedInstructions(dir)).status).toBe('pass');
      writeFileSync(file, 'x'.repeat(SHARED_INSTRUCTIONS_CHAR_CAP + 1));
      const over = await checkSharedInstructions(dir);
      expect(over.status).toBe('warn');
      expect(over.message).toContain('1501');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
