/**
 * Regression test: the [SECURITY] background-scan banner in route-handler.cjs
 * must appear at most once per session for a given security-audit.json mtime,
 * and appear again only when the audit file is updated or a new session starts.
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const RH_PATH = path.resolve(__dirname, '../../.claude/helpers/handlers/route-handler.cjs');

let tmpDir;
const savedQuiet = process.env.MONOMIND_HOOK_QUIET;

function loadRH() {
  delete require.cache[RH_PATH];
  return require(RH_PATH);
}

async function runRoute(sessionId, prompt = 'refactor the widget parser module') {
  const lines = [];
  const origLog = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    await loadRH().handle({
      prompt,
      hookInput: { session_id: sessionId },
      CWD: tmpDir,
      isSimpleCommand: () => false,
      _recordDecisionMarkers: () => {},
      _getBudgetStatus: () => null,
      _recordHookLatency: () => {},
      _buildKnowledgeSearchFn: () => async () => [],
      runWithTimeout: async (fn) => fn(),
      getMonographSuggestions: () => [],
      fs,
      path,
    });
  } finally {
    console.log = origLog;
  }
  return lines.join('\n');
}

describe('route-handler [SECURITY] notice deduplication', () => {
  beforeEach(() => {
    delete process.env.MONOMIND_HOOK_QUIET;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-banner-'));
    fs.mkdirSync(path.join(tmpDir, '.monomind', 'metrics'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.monomind', 'metrics', 'security-audit.json'),
      JSON.stringify({
        findings: [{ severity: 'medium', title: 'Missing .gitignore' }],
      }),
    );
  });

  afterEach(() => {
    if (savedQuiet === undefined) delete process.env.MONOMIND_HOOK_QUIET;
    else process.env.MONOMIND_HOOK_QUIET = savedQuiet;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('shows [SECURITY] once per session for unchanged findings', async () => {
    const first = await runRoute('sess-a', 'refactor the widget parser module');
    const second = await runRoute('sess-a', 'update unit tests for widget parser');
    expect(first).toContain('[SECURITY] 1 finding(s)');
    expect(second).not.toContain('[SECURITY]');
  });

  it('shows [SECURITY] again in a new session or when security-audit.json updates', async () => {
    expect(await runRoute('sess-a')).toContain('[SECURITY] 1 finding(s)');
    expect(await runRoute('sess-a')).not.toContain('[SECURITY]');

    // New session sees it once
    expect(await runRoute('sess-b')).toContain('[SECURITY] 1 finding(s)');
    expect(await runRoute('sess-b')).not.toContain('[SECURITY]');

    // Updated audit file (newer mtime) shows it again in sess-b
    const auditFile = path.join(tmpDir, '.monomind', 'metrics', 'security-audit.json');
    fs.writeFileSync(
      auditFile,
      JSON.stringify({
        findings: [
          { severity: 'medium', title: 'Missing .gitignore' },
          { severity: 'high', title: 'Hardcoded secret' },
        ],
      }),
    );
    const newer = new Date(Date.now() + 2000);
    fs.utimesSync(auditFile, newer, newer);
    expect(await runRoute('sess-b')).toContain('[SECURITY] 2 finding(s)');
    expect(await runRoute('sess-b')).not.toContain('[SECURITY]');
  });

  it('does not re-show [SECURITY] when concurrent sessions interleave (A, B, A, B)', async () => {
    expect(await runRoute('sess-a')).toContain('[SECURITY] 1 finding(s)');
    expect(await runRoute('sess-b')).toContain('[SECURITY] 1 finding(s)');
    expect(await runRoute('sess-a')).not.toContain('[SECURITY]');
    expect(await runRoute('sess-b')).not.toContain('[SECURITY]');

    // When the audit file updates, each concurrent session sees the new notice once.
    const auditFile = path.join(tmpDir, '.monomind', 'metrics', 'security-audit.json');
    fs.writeFileSync(
      auditFile,
      JSON.stringify({
        findings: [
          { severity: 'medium', title: 'Missing .gitignore' },
          { severity: 'high', title: 'Hardcoded secret' },
        ],
      }),
    );
    const newer = new Date(Date.now() + 2000);
    fs.utimesSync(auditFile, newer, newer);

    expect(await runRoute('sess-a')).toContain('[SECURITY] 2 finding(s)');
    expect(await runRoute('sess-b')).toContain('[SECURITY] 2 finding(s)');
    expect(await runRoute('sess-a')).not.toContain('[SECURITY]');
    expect(await runRoute('sess-b')).not.toContain('[SECURITY]');
  });
});
