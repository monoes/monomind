import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const INSTALL_SH = join(REPO_ROOT, 'scripts/install.sh');
const SKILL_PATH = join(REPO_ROOT, '.claude/skills/monoagent-image/SKILL.md');

function makeStubs(opts: { includeClaude?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mm-inst-'));
  const bin = join(dir, 'bin');
  const home = join(dir, 'home');
  const work = join(dir, 'work');
  const log = join(dir, 'calls.log');
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(log, '', 'utf8');

  const writeStub = (name: string, body: string) => {
    const p = join(bin, name);
    writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`, 'utf8');
    chmodSync(p, 0o755);
  };

  writeStub('npm', `echo "npm $*" >> "${log}"\nif [ "$1" = "-v" ]; then echo "10.0.0"; fi`);
  writeStub(
    'npx',
    `echo "npx $*" >> "${log}"\nif [[ "$*" == *"--version"* ]]; then echo "2.36.0"; fi`,
  );
  writeStub(
    'monomind',
    `echo "monomind $*" >> "${log}"\nif [ "$1" = "--version" ]; then echo "2.36.0"; fi`,
  );
  if (opts.includeClaude !== false) {
    writeStub(
      'claude',
      `echo "claude $*" >> "${log}"\nif [ "$1" = "--version" ]; then echo "1.0.0"; fi`,
    );
  }

  const nodeDir = dirname(process.execPath);
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${nodeDir}:/usr/bin:/bin`,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local/state'),
  };
  return { dir, home, work, log, env };
}

describe('monoagent-image skill profile', () => {
  it('does not hardcode a personal profile name', () => {
    const text = readFileSync(SKILL_PATH, 'utf8');
    expect(text).not.toMatch(/--profile\s+monoes\b/);
    expect(text).not.toContain('"monoes" profile');
  });
});

describe('scripts/install.sh', () => {
  it('passes bash -n syntax check', () => {
    execFileSync('bash', ['-n', INSTALL_SH], { stdio: 'pipe' });
  });

  it('--help reports the real default version (latest)', () => {
    const out = execFileSync('bash', [INSTALL_SH, '--help'], { encoding: 'utf8' });
    expect(out).toContain('(default: latest)');
    expect(out).not.toContain('(default: alpha)');
  });

  it('warns on unknown flags without refusing, runs init before doctor, and omits MONOMIND_CWD=$HOME', () => {
    const { work, log, env } = makeStubs({ includeClaude: true });
    const res = spawnSync('bash', [INSTALL_SH, '--full', '--bogus-flag'], {
      cwd: work,
      env,
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toMatch(/--bogus-flag/);

    const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
    const initIdx = calls.findIndex((c) => c.startsWith('monomind init'));
    const doctorIdx = calls.findIndex((c) => c.startsWith('monomind doctor'));
    expect(initIdx).toBeGreaterThanOrEqual(0);
    expect(doctorIdx).toBeGreaterThan(initIdx);

    const mcpAdd = calls.find((c) => c.startsWith('claude mcp add'));
    expect(mcpAdd).toBeDefined();
    expect(mcpAdd).not.toContain('MONOMIND_CWD=');
  });

  it('does not install claude-code unprompted and passes -y to npx', () => {
    const { work, log, env } = makeStubs({ includeClaude: false });
    const res = spawnSync('bash', [INSTALL_SH, '--doctor'], {
      cwd: work,
      env,
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);

    const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
    expect(calls.some((c) => c.includes('@anthropic-ai/claude-code'))).toBe(false);

    const npxCalls = calls.filter((c) => c.startsWith('npx '));
    expect(npxCalls.length).toBeGreaterThan(0);
    for (const c of npxCalls) {
      expect(c).toMatch(/^npx -y /);
    }
  });
});
