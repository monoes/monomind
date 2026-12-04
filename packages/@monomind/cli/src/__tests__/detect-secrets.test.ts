/**
 * detect-secrets had two independent gaps:
 *
 *   1. Every finding's `location.context` was the full, unescaped source
 *      line — sitting right next to the deliberately masked `location.masked`
 *      value, handing back exactly what masking exists to hide.
 *   2. `targetPath` reached the filesystem walker with no path validation at
 *      all, so a caller (or an agent following injected instructions) could
 *      point it at any readable path on disk and get real credentials
 *      echoed back into the calling LLM's context.
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type DetectSecretsInput,
  handler,
} from '../mcp-tools/quality/security-compliance/detect-secrets.js';
import { validateInput } from '../utils/input-guards.js';

// Built at runtime (not a literal) so it matches the aws-key pattern without
// this test file itself looking like it contains a real credential.
const FAKE_AWS_KEY = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');

function baseInput(targetPath: string): DetectSecretsInput {
  return {
    targetPath,
    secretTypes: ['aws-key'],
    excludePatterns: [],
    includeEntropy: false,
    entropyThreshold: 4.5,
    verifySecrets: false,
    scanHistory: false,
  };
}

async function run(input: DetectSecretsInput) {
  const result = await handler(input, { get: () => undefined });
  return JSON.parse(result.content[0].text);
}

// A fixture must live inside process.cwd() to be scannable (the containment
// checked below), so this file works in a temp directory of its own.
const originalCwd = process.cwd();
let workspace = '';
beforeAll(() => {
  workspace = mkdtempSync(join(tmpdir(), 'detect-secrets-'));
  process.chdir(workspace);
});
afterAll(() => {
  process.chdir(originalCwd);
  rmSync(workspace, { recursive: true, force: true });
});

describe('detect-secrets — context redaction', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(process.cwd(), '.tmp-detect-secrets-'));
    writeFileSync(join(dir, 'creds.env'), `AWS_KEY=${FAKE_AWS_KEY}\nother_line=fine\n`);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('never includes the raw secret in location.context', async () => {
    const output = await run(baseInput(dir));
    expect(output.success).toBe(true);
    expect(output.findings).toHaveLength(1);

    const [finding] = output.findings;
    expect(finding.location.masked).not.toBe(FAKE_AWS_KEY);
    expect(finding.location.context).not.toContain(FAKE_AWS_KEY);
    // Redacted, not just dropped — the masked form should still be visible for triage.
    expect(finding.location.context).toContain(finding.location.masked);
  });
});

describe('detect-secrets — targetPath containment', () => {
  it('rejects an absolute path outside the current working directory', async () => {
    const outside = tmpdir();
    const output = await run(baseInput(outside));
    expect(output.success).toBe(false);
    expect(output.error).toMatch(/targetPath/i);
    expect(output.findings).toEqual([]);
  });

  it('rejects a relative path that escapes cwd via ..', async () => {
    const output = await run(baseInput('../../../../etc'));
    expect(output.success).toBe(false);
    expect(output.error).toMatch(/targetPath/i);
  });

  it('still scans a legitimate path inside cwd', async () => {
    const dir = mkdtempSync(join(process.cwd(), '.tmp-detect-secrets-'));
    try {
      writeFileSync(join(dir, 'creds.env'), `AWS_KEY=${FAKE_AWS_KEY}\n`);
      const output = await run(baseInput(dir));
      expect(output.success).toBe(true);
      expect(output.findings).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const posix = process.platform !== 'win32';

describe('relative paths through a link are checked where they lead', () => {
  let outside = '';
  let dir = '';
  beforeEach(() => {
    outside = mkdtempSync(join(tmpdir(), 'detect-secrets-outside-'));
    dir = mkdtempSync(join(process.cwd(), '.tmp-detect-secrets-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)('refuses a relative path whose link leads outside cwd', async () => {
    symlinkSync(outside, join(dir, 'away'));
    const rel = join(dir.slice(process.cwd().length + 1), 'away');

    expect(validateInput(rel, { type: 'path' }).valid).toBe(false);
    const output = await run(baseInput(rel));
    expect(output.success).toBe(false);
    expect(output.error).toMatch(/targetPath/i);
  });

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)('accepts a relative path whose link stays inside cwd', () => {
    mkdirSync(join(dir, 'real'));
    symlinkSync(join(dir, 'real'), join(dir, 'near'));
    const rel = join(dir.slice(process.cwd().length + 1), 'near');

    expect(validateInput(rel, { type: 'path' }).valid).toBe(true);
  });
});

describe('names that only begin with two dots', () => {
  it('accepts a folder inside cwd whose name starts with ..', () => {
    const dir = mkdtempSync(join(process.cwd(), '..tmp-detect-secrets-'));
    try {
      expect(validateInput(dir.slice(process.cwd().length + 1), { type: 'path' }).valid).toBe(true);
      expect(validateInput(dir, { type: 'path' }).valid).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('detect-secrets — the walk stays in the folder it was given', () => {
  let outside = '';
  let dir = '';
  beforeEach(() => {
    outside = mkdtempSync(join(tmpdir(), 'detect-secrets-outside-'));
    dir = mkdtempSync(join(process.cwd(), '.tmp-detect-secrets-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)('does not follow a link back into the folder', async () => {
    writeFileSync(join(dir, 'creds.env'), `AWS_KEY=${FAKE_AWS_KEY}\n`);
    symlinkSync('.', join(dir, 'self'));
    const output = await run(baseInput(dir));

    expect(output.success).toBe(true);
    expect(output.findings).toHaveLength(1);
    expect(output.metadata.symlinksSkipped).toBe(1);
  });

  // reason: creating symlinks needs elevated rights on Windows
  it.skipIf(!posix)('does not read a linked file or folder outside it', async () => {
    writeFileSync(join(outside, 'creds.env'), `AWS_KEY=${FAKE_AWS_KEY}\n`);
    symlinkSync(join(outside, 'creds.env'), join(dir, 'linked.env'));
    symlinkSync(outside, join(dir, 'linked-dir'));
    const output = await run(baseInput(dir));

    expect(output.success).toBe(true);
    expect(output.findings).toEqual([]);
    expect(output.metadata.symlinksSkipped).toBe(2);
  });

  it('stops descending past the depth limit and says so', async () => {
    let deep = dir;
    for (let i = 0; i < 40; i++) deep = join(deep, 'd');
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, 'creds.env'), `AWS_KEY=${FAKE_AWS_KEY}\n`);
    writeFileSync(join(dir, 'top.env'), `AWS_KEY=${FAKE_AWS_KEY}\n`);
    const output = await run(baseInput(dir));

    expect(output.success).toBe(true);
    expect(output.findings).toHaveLength(1);
    expect(output.metadata.dirsSkippedTooDeep).toBeGreaterThan(0);
  });
});
