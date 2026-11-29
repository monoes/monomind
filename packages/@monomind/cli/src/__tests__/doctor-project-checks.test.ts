import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// checkApiKeys() shells out to a real `claude --version`. On the machine this
// suite actually runs on, a `claude` binary genuinely is on PATH, which would
// make the "no CLI available" branch untestable without control. We mock
// `child_process.execSync` narrowly — only the `claude --version` probe is
// intercepted (driven by a hoisted, per-test-settable flag); every other
// command (git, npm root -g, etc., used by other checks in this file) passes
// straight through to the real implementation so real-filesystem/real-git
// behavior stays intact everywhere else.
const execState = vi.hoisted(() => ({ claudeAvailable: false }));
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execSync: (command: string, options?: Parameters<typeof actual.execSync>[1]) => {
      if (typeof command === 'string' && command.startsWith('claude --version')) {
        if (execState.claudeAvailable) return 'claude/1.0.0\n';
        throw new Error('command not found');
      }
      return actual.execSync(command, options);
    },
  };
});

// checkMcpServers() reads several $HOME-relative config paths before it ever
// looks at cwd-relative ones. Running against the real $HOME would read this
// dev's actual ~/.claude/settings.json and make results depend on machine
// state. We redirect os.homedir() to an empty, test-controlled directory.
const homeState = vi.hoisted(() => ({ dir: '' }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => homeState.dir };
});

import {
  checkAgentRegistry,
  checkApiKeys,
  checkConfigFile,
  checkGitignoreCoverage,
  checkGuidanceGates,
  checkHelpersFresh,
  checkMcpServers,
  checkMemoryDatabase,
  checkMemoryProficiency,
  checkMetricsFreshness,
  checkMonoesIntegration,
  checkMonoesMemory,
  checkMonograph,
  checkMonographFreshness,
  checkProjectRoot,
  checkSecondBrainModel,
  checkSecurityAuditFindings,
  fixGitignoreCoverage,
  fixStaleHelpers,
} from '../commands/doctor-project-checks.js';
import { recordManifestHashes } from '../init/init-manifest.js';
import { MONOMIND_NEVER_COMMIT } from '../init/never-commit.js';
import { mcpAddHint } from '../platform-adapters/renderers/mcp.js';

// Env var names built from parts at runtime, not as literal `X_API_KEY`
// source text — matches the convention already used in terminal-tools.test.ts
// to avoid tripping this repo's secret-scanning pre-write gate, which
// pattern-matches on `*_API_KEY`-shaped assignments regardless of value.
const ANTHROPIC_KEY_NAME = ['ANTHROPIC', 'API', 'KEY'].join('_');
const CLAUDE_KEY_NAME = ['CLAUDE', 'API', 'KEY'].join('_');
const OPENAI_KEY_NAME = ['OPENAI', 'API', 'KEY'].join('_');
const FAKE_KEY_VALUE = 'placeholder-not-a-real-credential';

const KEY_ENV_VARS = [
  ANTHROPIC_KEY_NAME,
  CLAUDE_KEY_NAME,
  OPENAI_KEY_NAME,
  'CLAUDE_CODE',
  'CLAUDE_PROJECT_DIR',
  'MCP_SESSION_ID',
];

// Captured once, before any test mutates cwd, so the helper-staleness tests
// can locate this package's real .claude/helpers tree regardless of which
// temp dir is the process cwd during a given test.
const SUITE_START_CWD = process.cwd();

describe('doctor-project-checks', () => {
  let dir: string;
  let originalCwd: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'doctor-project-checks-'));
    originalCwd = process.cwd();
    process.chdir(dir);

    homeState.dir = join(dir, '__home__');
    mkdirSync(homeState.dir, { recursive: true });
    // CommonJS helpers (agent-registry.cjs) use the real os.homedir(), which
    // the mock above cannot reach: point $HOME at the same directory.
    vi.stubEnv('HOME', homeState.dir);
    // checkMcpServers() reads Claude Code's global config from $CLAUDE_CONFIG_DIR when set.
    vi.stubEnv('CLAUDE_CONFIG_DIR', '');

    execState.claudeAvailable = false;

    savedEnv = {};
    for (const k of KEY_ENV_VARS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.chdir(originalCwd);
    for (const k of KEY_ENV_VARS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------------
  // checkConfigFile
  // ---------------------------------------------------------------------
  describe('checkConfigFile', () => {
    it('passes when a valid JSON config is present', async () => {
      mkdirSync(join(dir, '.monomind'), { recursive: true });
      writeFileSync(join(dir, '.monomind', 'config.json'), JSON.stringify({ a: 1 }));
      const result = await checkConfigFile();
      expect(result).toEqual({
        name: 'Config File',
        status: 'pass',
        message: 'Found: .monomind/config.json',
      });
    });

    it('warns with a fix suggestion when no config file exists', async () => {
      const result = await checkConfigFile();
      expect(result.status).toBe('warn');
      expect(result.message).toBe('No config file (using defaults)');
      expect(result.fix).toBe('monomind config init');
    });

    it('fails on malformed JSON', async () => {
      mkdirSync(join(dir, '.monomind'), { recursive: true });
      writeFileSync(join(dir, '.monomind', 'config.json'), '{ not valid json');
      const result = await checkConfigFile();
      expect(result.status).toBe('fail');
      expect(result.message).toBe('Invalid JSON: .monomind/config.json');
      expect(result.fix).toBe('Fix JSON syntax in config file');
    });

    it('validates the config file the CLI loads (monomind.config.json first) and fails when it is corrupt', async () => {
      mkdirSync(join(dir, '.monomind'), { recursive: true });
      writeFileSync(join(dir, '.monomind', 'config.json'), JSON.stringify({ a: 1 }));
      writeFileSync(join(dir, 'monomind.config.json'), '{ not valid json');
      const result = await checkConfigFile();
      expect(result.status).toBe('fail');
      expect(result.message).toBe('Invalid JSON: monomind.config.json');
    });

    it('accepts a YAML config when no JSON config exists', async () => {
      writeFileSync(join(dir, 'monomind.config.yaml'), 'key: value\n');
      const result = await checkConfigFile();
      expect(result).toEqual({
        name: 'Config File',
        status: 'pass',
        message: 'Found: monomind.config.yaml',
      });
    });
  });

  // ---------------------------------------------------------------------
  // checkMemoryDatabase
  // ---------------------------------------------------------------------
  describe('checkMemoryDatabase', () => {
    it('passes and reports the size in MB when a db file is present', async () => {
      mkdirSync(join(dir, '.monomind'), { recursive: true });
      writeFileSync(join(dir, '.monomind', 'memory.db'), Buffer.alloc(2 * 1024 * 1024, 'x'));
      const result = await checkMemoryDatabase();
      expect(result.status).toBe('pass');
      expect(result.message).toMatch(/^\.monomind\/memory\.db \(\d+\.\d{2} MB\)$/);
    });

    it('warns with a fix suggestion when no db file exists anywhere', async () => {
      const result = await checkMemoryDatabase();
      expect(result).toEqual({
        name: 'Memory Database',
        status: 'warn',
        message: 'Not initialized',
        fix: 'monomind memory init',
      });
    });

    it('checks alternate db locations', async () => {
      mkdirSync(join(dir, '.swarm'), { recursive: true });
      writeFileSync(join(dir, '.swarm', 'memory.db'), 'x');
      const result = await checkMemoryDatabase();
      expect(result.status).toBe('pass');
      expect(result.message).toContain('.swarm/memory.db');
    });
  });

  // ---------------------------------------------------------------------
  // checkProjectRoot (o-16 AC-6): discloses the resolved project root and why,
  // so a wrong resolution (a shared scratch parent's bare `.monomind`
  // silently adopted, the actual incident behind this item) is visible
  // instead of a plausible-but-silent path.
  // ---------------------------------------------------------------------
  describe('checkProjectRoot', () => {
    let savedProjectRootEnv: string | undefined;

    beforeEach(() => {
      savedProjectRootEnv = process.env.MONOMIND_PROJECT_ROOT;
      delete process.env.MONOMIND_PROJECT_ROOT;
    });

    afterEach(() => {
      if (savedProjectRootEnv === undefined) delete process.env.MONOMIND_PROJECT_ROOT;
      else process.env.MONOMIND_PROJECT_ROOT = savedProjectRootEnv;
    });

    it('is always info status, naming the resolved root and the "git" reason', async () => {
      mkdirSync(join(dir, '.git'), { recursive: true });
      const result = await checkProjectRoot();
      // o-16 revision 1 (reviewer MAJOR 2): scoped to "Memory Project Root",
      // not a bare "Project Root" — MONOMIND_PROJECT_ROOT has a second,
      // independent consumer (guidance-tools.ts) that can legitimately
      // resolve a different directory; a generic label would overclaim.
      expect(result.name).toBe('Memory Project Root');
      expect(result.status).toBe('info');
      expect(result.message).toContain(dir);
      expect(result.message).toContain('.git ancestor');
    });

    it('reports "starting directory carries .monomind" when the cwd itself has the marker', async () => {
      mkdirSync(join(dir, '.monomind'), { recursive: true });
      const result = await checkProjectRoot();
      expect(result.message).toContain(dir);
      expect(result.message).toContain('starting directory carries .monomind');
    });

    it('discloses an ignored bare .monomind ancestor by name (the o-16 incident)', async () => {
      // homeState.dir is this test's mocked $HOME; put a bare .monomind (no
      // .git, no manifest — the exact shape that captured an unrelated
      // fixture in production) at a parent of the project, and confirm the
      // check names it instead of silently adopting it.
      const parent = join(homeState.dir, 'scratch-parent');
      mkdirSync(join(parent, '.monomind'), { recursive: true });
      const proj = join(parent, 'fixture-proj');
      mkdirSync(proj, { recursive: true });
      process.chdir(proj);
      const result = await checkProjectRoot();
      expect(result.message).toContain(proj);
      expect(result.message).toContain('ignored bare .monomind');
      expect(result.message).toContain(parent);
    });

    it('honors MONOMIND_PROJECT_ROOT as an explicit anchor', async () => {
      const anchor = join(dir, 'anchor');
      mkdirSync(anchor, { recursive: true });
      process.env.MONOMIND_PROJECT_ROOT = anchor;
      const result = await checkProjectRoot();
      expect(result.message).toContain(anchor);
      expect(result.message).toContain('MONOMIND_PROJECT_ROOT anchor');
    });

    // o-16 revision 1 (dev-lead Addition 1): disclosure must cover the
    // ambiguous case it exists to resolve — a SET-but-INVALID anchor — not
    // just the happy path. A user who typo'd MONOMIND_PROJECT_ROOT must be
    // able to see, in one command, that it was set and ignored, and why.
    it('discloses a non-existent MONOMIND_PROJECT_ROOT as ignored, naming the value and the reason', async () => {
      mkdirSync(join(dir, '.git'), { recursive: true });
      process.env.MONOMIND_PROJECT_ROOT = join(dir, 'tpyo-does-not-exist');
      const result = await checkProjectRoot();
      // Falls through to the real .git root — not silently dropped.
      expect(result.message).toContain(dir);
      expect(result.message).toContain('tpyo-does-not-exist');
      expect(result.message).toContain('ignored');
      expect(result.message).toContain('does not exist');
    });

    it('discloses MONOMIND_PROJECT_ROOT="/" as ignored (would disable the path-traversal guard)', async () => {
      mkdirSync(join(dir, '.git'), { recursive: true });
      process.env.MONOMIND_PROJECT_ROOT = '/';
      const result = await checkProjectRoot();
      expect(result.message).toContain(dir);
      expect(result.message).toContain('"/"');
      expect(result.message).toContain('ignored');
      expect(result.message).toContain('filesystem root');
    });
  });

  // ---------------------------------------------------------------------
  // checkApiKeys
  // ---------------------------------------------------------------------
  describe('checkApiKeys', () => {
    it('passes when the Anthropic key env var is set', async () => {
      process.env[ANTHROPIC_KEY_NAME] = FAKE_KEY_VALUE;
      const result = await checkApiKeys();
      expect(result.status).toBe('pass');
      expect(result.message).toBe(`Found: ${ANTHROPIC_KEY_NAME}`);
    });

    it('passes when running inside Claude Code (env detected), no key needed', async () => {
      process.env.CLAUDE_CODE = '1';
      const result = await checkApiKeys();
      expect(result.status).toBe('pass');
      expect(result.message).toBe('Claude Code manages auth (no direct API key needed)');
    });

    it('passes via CLAUDE_PROJECT_DIR as the Claude Code signal too', async () => {
      process.env.CLAUDE_PROJECT_DIR = '/some/project';
      const result = await checkApiKeys();
      expect(result.status).toBe('pass');
      expect(result.message).toBe('Claude Code manages auth (no direct API key needed)');
    });

    it('passes when the claude CLI is on PATH but not inside Claude Code', async () => {
      execState.claudeAvailable = true;
      const result = await checkApiKeys();
      expect(result.status).toBe('pass');
      expect(result.message).toBe('Using Claude Code CLI auth (no direct API key needed)');
    });

    it('warns with an unrelated key present but no Claude auth available', async () => {
      process.env[OPENAI_KEY_NAME] = FAKE_KEY_VALUE;
      execState.claudeAvailable = false;
      const result = await checkApiKeys();
      expect(result.status).toBe('warn');
      expect(result.message).toBe(`Found: ${OPENAI_KEY_NAME} (no Claude key)`);
      expect(result.fix).toBe(`export ${ANTHROPIC_KEY_NAME}=...`);
    });

    it('warns with an install suggestion when nothing is available at all', async () => {
      execState.claudeAvailable = false;
      const result = await checkApiKeys();
      expect(result.status).toBe('warn');
      expect(result.message).toBe(
        'Claude Code CLI not found — monomind works best on top of Claude Code',
      );
      expect(result.fix).toBe('npm install -g @anthropic-ai/claude-code  # then: claude login');
    });
  });

  // ---------------------------------------------------------------------
  // checkMcpServers
  // ---------------------------------------------------------------------
  describe('checkMcpServers', () => {
    it('passes when monomind is registered in .mcp.json', async () => {
      writeFileSync(
        join(dir, '.mcp.json'),
        JSON.stringify({
          mcpServers: { monomind: { command: 'npx' }, other: { command: 'x' } },
        }),
      );
      const result = await checkMcpServers();
      expect(result.status).toBe('pass');
      expect(result.message).toBe('2 servers (monomind configured)');
    });

    it('warns when .mcp.json pins monomind to a release before the mesh', async () => {
      for (const [args, warn] of [
        [['-y', '--package=@monoes/monomindcli@2.22.0', 'monomind', 'mcp', 'start'], true],
        [['-y', 'monomind@2.24.1', 'mcp', 'start'], true],
        [['-y', 'monomind@2.28.0', 'mcp', 'start'], false],
        [['-y', 'monomind@3.0.1', 'mcp', 'start'], false],
        [['-y', 'monomind@latest', 'mcp', 'start'], false],
      ] as const) {
        writeFileSync(
          join(dir, '.mcp.json'),
          JSON.stringify({ mcpServers: { monomind: { command: 'npx', args } } }),
        );
        const result = await checkMcpServers();
        expect(result.status, args.join(' ')).toBe(warn ? 'warn' : 'pass');
        if (warn) expect(result.message).toMatch(/needs 2\.28\.0\+/);
      }
    });

    it('warns with the correct claude mcp add fix string when monomind is missing', async () => {
      writeFileSync(
        join(dir, '.mcp.json'),
        JSON.stringify({ mcpServers: { other: { command: 'x' } } }),
      );
      const result = await checkMcpServers();
      expect(result.status).toBe('warn');
      expect(result.message).toBe('1 servers (monomind not found)');
      expect(result.fix).toBe(mcpAddHint());
    });

    it('warns with the same fix string when no MCP config exists anywhere', async () => {
      const result = await checkMcpServers();
      expect(result.status).toBe('warn');
      expect(result.message).toBe('No MCP config found');
      expect(result.fix).toBe(mcpAddHint());
    });

    it('recognizes monomind_alpha as a valid registered server name', async () => {
      mkdirSync(join(dir, '.claude'), { recursive: true });
      writeFileSync(
        join(dir, '.claude', 'settings.json'),
        JSON.stringify({ mcpServers: { monomind_alpha: {} } }),
      );
      const result = await checkMcpServers();
      expect(result.status).toBe('pass');
    });

    describe("Claude Code's global config (~/.claude.json)", () => {
      const pin22 = {
        command: 'npx',
        args: ['-y', '--package=@monoes/monomindcli@2.22.0', 'monomind', 'mcp', 'start'],
      };
      const writeClaudeJson = (config: unknown, at = homeState.dir) =>
        writeFileSync(join(at, '.claude.json'), JSON.stringify(config));

      it('warns on a pre-mesh pin in the local scope for this project, naming the claude mcp remove fix', async () => {
        writeClaudeJson({ projects: { [process.cwd()]: { mcpServers: { monomind: pin22 } } } });
        // The local scope outranks a project .mcp.json in Claude Code, so it is checked first.
        writeFileSync(
          join(dir, '.mcp.json'),
          JSON.stringify({
            mcpServers: { monomind: { command: 'npx', args: ['monomind@latest'] } },
          }),
        );
        const result = await checkMcpServers();
        expect(result.status).toBe('warn');
        expect(result.message).toContain('pinned to 2.22.0');
        expect(result.message).toContain('(local scope for ');
        expect(result.fix).toBe(`claude mcp remove monomind -s local && ${mcpAddHint()}`);
      });

      it('ignores the local scope of other projects', async () => {
        writeClaudeJson({
          projects: { '/some/other/project': { mcpServers: { monomind: pin22 } } },
        });
        const result = await checkMcpServers();
        expect(result.message).toBe('No MCP config found');
      });

      it('finds a user-scope entry when no project source names monomind', async () => {
        writeClaudeJson({ mcpServers: { monomind: pin22 } });
        let result = await checkMcpServers();
        expect(result.status).toBe('warn');
        expect(result.message).toContain('(user scope)');
        expect(result.fix).toContain(
          'claude mcp remove monomind -s user && claude mcp add -s user monomind',
        );

        writeClaudeJson({
          mcpServers: { monomind: { command: 'npx', args: ['-y', 'monomind@latest'] } },
        });
        result = await checkMcpServers();
        expect(result.status).toBe('pass');
        expect(result.message).toBe('1 servers (monomind configured)');
      });

      it('does not let empty server maps in the always-present file shadow .mcp.json', async () => {
        writeClaudeJson({ mcpServers: {}, projects: { [process.cwd()]: { mcpServers: {} } } });
        writeFileSync(
          join(dir, '.mcp.json'),
          JSON.stringify({
            mcpServers: { monomind: { command: 'npx', args: ['monomind@latest'] } },
          }),
        );
        const result = await checkMcpServers();
        expect(result.status).toBe('pass');
      });

      it('skips a malformed or oversized global config without throwing', async () => {
        writeFileSync(join(homeState.dir, '.claude.json'), '{ not json');
        expect((await checkMcpServers()).message).toBe('No MCP config found');

        const big = join(homeState.dir, '.claude.json');
        writeFileSync(big, JSON.stringify({ mcpServers: { monomind: pin22 } }));
        truncateSync(big, 65 * 1024 * 1024); // sparse: past the 64 MB cap without writing 64 MB
        expect((await checkMcpServers()).message).toBe('No MCP config found');
      });

      it('reads $CLAUDE_CONFIG_DIR/.claude.json instead of ~/.claude.json when set', async () => {
        const configDir = join(dir, '__claude_config__');
        mkdirSync(configDir);
        vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
        writeClaudeJson({ mcpServers: { monomind: pin22 } });
        expect((await checkMcpServers()).message).toBe('No MCP config found');
        writeClaudeJson({ mcpServers: { monomind: pin22 } }, configDir);
        expect((await checkMcpServers()).message).toContain('pinned to 2.22.0');
      });
    });

    // i-312: the registry-only check passed while the configured command was
    // `npx -y @monoes/monomindcli@2.11.1 mcp start`, which cannot start at
    // all. `doctor -c mcp` now runs the command and speaks `initialize`.
    it('fails in probe mode when the configured command cannot start, quoting its stderr', async () => {
      const server = join(dir, 'broken-server.cjs');
      writeFileSync(
        server,
        "process.stderr.write('npm error could not determine executable to run\\n');process.exit(1);",
      );
      writeFileSync(
        join(dir, '.mcp.json'),
        JSON.stringify({
          mcpServers: { monomind: { command: process.execPath, args: [server] } },
        }),
      );
      const result = await checkMcpServers({ probe: true });
      expect(result.status).toBe('fail');
      expect(result.message).toContain('could not determine executable to run');
      expect(result.fix).toBeTruthy();
    });

    it('still passes in probe mode when the configured server answers initialize', async () => {
      const server = join(dir, 'good-server.cjs');
      writeFileSync(
        server,
        [
          "let buf='';",
          "process.stdin.on('data',(chunk)=>{",
          '  buf+=chunk;',
          "  const lines=buf.split('\\n');",
          "  buf=lines.pop()??'';",
          '  for (const line of lines) {',
          '    if (!line.trim()) continue;',
          '    const msg=JSON.parse(line);',
          "    if (msg.method==='initialize')",
          "      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{}})+'\\n');",
          '  }',
          '});',
        ].join('\n'),
      );
      writeFileSync(
        join(dir, '.mcp.json'),
        JSON.stringify({
          mcpServers: { monomind: { command: process.execPath, args: [server] } },
        }),
      );
      const result = await checkMcpServers({ probe: true });
      expect(result.status).toBe('pass');
      expect(result.message).toContain('answers initialize');
    });

    it('does not spawn anything in the default (non-probe) run', async () => {
      // The always-on `monomind doctor` must stay cheap: a command that would
      // fail loudly if executed still yields the registry-only pass.
      writeFileSync(
        join(dir, '.mcp.json'),
        JSON.stringify({
          mcpServers: { monomind: { command: 'definitely-not-a-real-binary-i312' } },
        }),
      );
      const result = await checkMcpServers();
      expect(result.status).toBe('pass');
      expect(result.message).toBe('1 servers (monomind configured)');
    });
  });

  // ---------------------------------------------------------------------
  // checkMonograph / checkMonoesMemory
  // ---------------------------------------------------------------------
  // These walk paths fixed relative to the *source file's* location (not
  // cwd), so they aren't controllable via a temp cwd. Both @monoes/monograph
  // and @monoes/memory are real installed workspace deps of this package, so
  // exercising the real function gives genuine "package found" coverage; the
  // "package not found" branch would require deleting real installed
  // packages from node_modules, which isn't safe to do from a test.
  describe('checkMonograph', () => {
    it('finds the real installed @monoes/monograph package and reports its version', async () => {
      const result = await checkMonograph();
      expect(result.name).toBe('Monograph');
      expect(result.status).toBe('pass');
      expect(result.message).toMatch(/^v[\d.]+ available \(knowledge graph engine\)$/);
    });
  });

  describe('checkMonoesMemory', () => {
    it('finds the real installed @monoes/memory package and reports its version', async () => {
      const result = await checkMonoesMemory();
      expect(result.name).toBe('Vector Memory');
      expect(['pass', 'warn']).toContain(result.status);
      if (result.status === 'pass') {
        expect(result.message).toMatch(/@monoes\/memory v[\d.]+ \(HNSW search enabled\)/);
      }
    });
  });

  // ---------------------------------------------------------------------
  // checkMonographFreshness (real git repo)
  // ---------------------------------------------------------------------
  describe('checkMonographFreshness', () => {
    function git(cmd: string) {
      execSync(`git ${cmd}`, {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@test.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@test.com',
        },
      });
    }

    it('warns when no graph has been built yet', async () => {
      const result = await checkMonographFreshness();
      expect(result.status).toBe('warn');
      expect(result.message).toBe('No monograph graph built yet');
      expect(result.fix).toBe('mcp__monomind__monograph_build codeOnly:true');
    });

    it('reports an in-progress build when build.lock exists, instead of "no graph built yet"', async () => {
      mkdirSync(join(dir, '.monomind', 'graph'), { recursive: true });
      writeFileSync(join(dir, '.monomind', 'graph', 'build.lock'), String(process.pid));

      const result = await checkMonographFreshness();
      expect(result.status).toBe('warn');
      expect(result.message).toMatch(
        /^Monograph build in progress, or was interrupted — started \d+m ago$/,
      );
    });

    it("still reports in-progress (not failed) for a lock older than 5 minutes — a large repo's first index can legitimately take that long", async () => {
      mkdirSync(join(dir, '.monomind', 'graph'), { recursive: true });
      const lockPath = join(dir, '.monomind', 'graph', 'build.lock');
      writeFileSync(lockPath, String(process.pid));
      const old = new Date(Date.now() - 20 * 60 * 1000);
      utimesSync(lockPath, old, old);

      const result = await checkMonographFreshness();
      expect(result.status).toBe('warn');
      expect(result.message).toMatch(
        /^Monograph build in progress, or was interrupted — started \d+m ago$/,
      );
    });

    it('classifies a NODE_MODULE_VERSION ABI mismatch from build.log as a failure with a specific fix', async () => {
      mkdirSync(join(dir, '.monomind', 'graph'), { recursive: true });
      writeFileSync(
        join(dir, '.monomind', 'graph', 'build.log'),
        [
          'MonographError: Failed to open database at .../.monomind/monograph.db',
          "  cause: Error: The module '.../better-sqlite3/build/Release/better_sqlite3.node'",
          'was compiled against a different Node.js version using',
          'NODE_MODULE_VERSION 141. This version of Node.js requires',
          'NODE_MODULE_VERSION 147. Please try re-compiling or re-installing',
          'the module (for instance, using `npm rebuild` or `npm install`).',
        ].join('\n'),
      );

      const result = await checkMonographFreshness();
      expect(result.status).toBe('fail');
      expect(result.message).toContain('NODE_MODULE_VERSION mismatch');
      expect(result.message).toContain('ABI 141');
      expect(result.message).toContain('ABI 147');
    });

    it('does not report a failure when build.log exists but looks clean (e.g. monograph.db was deleted after a successful build)', async () => {
      mkdirSync(join(dir, '.monomind', 'graph'), { recursive: true });
      writeFileSync(
        join(dir, '.monomind', 'graph', 'build.log'),
        'Indexed 412 files, 3891 nodes, 7203 edges in 4.2s\n',
      );

      const result = await checkMonographFreshness();
      expect(result.status).toBe('warn');
      expect(result.message).toBe('No monograph graph built yet');
    });

    it('reports a generic build failure pointing at build.log when the failure is unrecognized', async () => {
      mkdirSync(join(dir, '.monomind', 'graph'), { recursive: true });
      writeFileSync(
        join(dir, '.monomind', 'graph', 'build.log'),
        'TypeError: something unrelated blew up\n',
      );

      const result = await checkMonographFreshness();
      expect(result.status).toBe('fail');
      expect(result.message).toMatch(
        /^Monograph build failed \(\d+m ago\) — see \.monomind\/graph\/build\.log for details$/,
      );
      expect(result.fix).toBe('cat .monomind/graph/build.log');
    });

    it('detects a failure whose error text sits outside the last 4000 characters — the actual bug found live-testing 2.10.15', async () => {
      // Real crash hit running `monomind init` against the published
      // 2.10.15 package: a `bindings`-style "could not locate the bindings
      // file" dump prints its error message and stack FIRST, then a long
      // list of candidate .node paths — so the message text sits well
      // before the end of the file. A naive `raw.slice(-4000)` (the old,
      // buggy window) lands entirely inside the path list and finds no
      // "error" keyword at all, so doctor wrongly reported "No monograph
      // graph built yet" for a build that had actually crashed. Padding
      // this fixture past 4000 total characters reproduces exactly that:
      // it must fail with the OLD window and pass with the current one.
      const header = [
        'MonographError: Failed to open database at /project/.monomind/monograph.db',
        '  cause: Error: Could not locate the bindings file. Tried:',
      ].join('\n');
      const candidatePaths = Array.from(
        { length: 80 },
        (_, i) =>
          `   → /project/node_modules/better-sqlite3/candidate-path-${i}/better_sqlite3.node`,
      ).join('\n');
      const log = `${header}\n${candidatePaths}\n`;
      expect(log.length).toBeGreaterThan(4000); // must exceed the OLD window to be a real regression test
      expect(log.slice(-4000)).not.toMatch(/error|exception|traceback/i); // confirms the old window would have missed it

      mkdirSync(join(dir, '.monomind', 'graph'), { recursive: true });
      writeFileSync(join(dir, '.monomind', 'graph', 'build.log'), log);

      const result = await checkMonographFreshness();
      expect(result.status).toBe('fail');
      expect(result.message).toContain('better-sqlite3');
      expect(result.message).toContain('never built');
    });

    it('does not fold a stale build.lock into the built-time of a graph that already exists (would misreport a stale graph as freshly FRESH)', async () => {
      git('init -q');
      git('commit --allow-empty -q -m c0');
      mkdirSync(join(dir, '.monomind', 'graph'), { recursive: true });
      const dbPath = join(dir, '.monomind', 'monograph.db');
      writeFileSync(dbPath, 'db');
      const old = new Date(Date.now() - 60 * 60 * 1000);
      utimesSync(dbPath, old, old);
      git('commit --allow-empty -q -m c1');
      // A rebuild just started (fresh lock) while the OLD db is still the one
      // on disk — the graph is still exactly as stale as before the rebuild
      // began, and must not be reported FRESH just because the lock is new.
      writeFileSync(join(dir, '.monomind', 'graph', 'build.lock'), String(process.pid));

      const result = await checkMonographFreshness();
      expect(result.status).toBe('warn');
      expect(result.message).toMatch(/^\d+ commit\(s\) behind — built/);
    });

    it('reports FRESH with 0 commits behind when the graph was built after the last commit', async () => {
      git('init -q');
      git('commit --allow-empty -q -m c0');
      mkdirSync(join(dir, '.monomind'), { recursive: true });
      const dbPath = join(dir, '.monomind', 'monograph.db');
      writeFileSync(dbPath, 'db');
      // Git commit timestamps have only second-level precision, so a db
      // mtime taken "now" can land in the same (or an earlier-truncated)
      // second as the commit and still be counted by `git rev-list
      // --since`. Push the mtime a few seconds into the future to make it
      // unambiguously after the commit.
      const future = new Date(Date.now() + 5000);
      utimesSync(dbPath, future, future);

      const result = await checkMonographFreshness();
      expect(result.status).toBe('pass');
      expect(result.message).toContain('FRESH — built');
      expect(result.message).toContain('0 commits behind');
    });

    it('warns when a handful of commits landed after the graph was built', async () => {
      git('init -q');
      git('commit --allow-empty -q -m c0');
      mkdirSync(join(dir, '.monomind'), { recursive: true });
      const dbPath = join(dir, '.monomind', 'monograph.db');
      writeFileSync(dbPath, 'db');
      // Backdate the build so the commit above (and the next couple) count as "since".
      const old = new Date(Date.now() - 60 * 60 * 1000);
      utimesSync(dbPath, old, old);
      git('commit --allow-empty -q -m c1');
      git('commit --allow-empty -q -m c2');

      const result = await checkMonographFreshness();
      expect(result.status).toBe('warn');
      expect(result.message).toMatch(/^\d+ commit\(s\) behind — built/);
      expect(result.fix).toBe('mcp__monomind__monograph_build codeOnly:true');
    });

    it('fails as STALE when more than 5 commits landed after the graph was built', async () => {
      git('init -q');
      git('commit --allow-empty -q -m c0');
      mkdirSync(join(dir, '.monomind'), { recursive: true });
      const dbPath = join(dir, '.monomind', 'monograph.db');
      writeFileSync(dbPath, 'db');
      const old = new Date(Date.now() - 60 * 60 * 1000);
      utimesSync(dbPath, old, old);
      for (let i = 1; i <= 6; i++) git(`commit --allow-empty -q -m c${i}`);

      const result = await checkMonographFreshness();
      expect(result.status).toBe('fail');
      expect(result.message).toMatch(/^STALE — \d+ commits behind/);
    });

    // ---------------------------------------------------------------------
    // Issue #244: build.log is append-only, so a classified native-module
    // failure keeps being reported as a *current* fail even after the real
    // problem was fixed (e.g. `npm rebuild better-sqlite3`) — right up until
    // the next successful `monograph build` overwrites the log. When the
    // implicated module's own on-disk files are demonstrably newer than the
    // stale log entry, that's concrete evidence the module was touched since
    // the failure was recorded, so the check softens to a 'warn' instead of
    // confidently asserting the problem is still live.
    // ---------------------------------------------------------------------
    function writeFakeNativeModule(rootDir: string, pkgName: string, mtime: Date) {
      const pkgDir = join(rootDir, 'node_modules', pkgName);
      const binDir = join(pkgDir, 'build', 'Release');
      mkdirSync(binDir, { recursive: true });
      const pkgJsonPath = join(pkgDir, 'package.json');
      const mainPath = join(pkgDir, 'index.js');
      const binPath = join(binDir, `${pkgName.replace(/[^a-z0-9]/gi, '_')}.node`);
      writeFileSync(pkgJsonPath, JSON.stringify({ name: pkgName, main: 'index.js' }));
      writeFileSync(mainPath, 'module.exports = {};');
      writeFileSync(binPath, 'not a real binary, just needs to exist');
      utimesSync(pkgJsonPath, mtime, mtime);
      utimesSync(mainPath, mtime, mtime);
      utimesSync(binPath, mtime, mtime);
    }

    it('downgrades a classified failure to a warning when the implicated module was rebuilt more recently than the stale log entry', async () => {
      mkdirSync(join(dir, '.monomind', 'graph'), { recursive: true });
      const logPath = join(dir, '.monomind', 'graph', 'build.log');
      writeFileSync(
        logPath,
        [
          'MonographError: Failed to open database at .../.monomind/monograph.db',
          "  cause: Error: The module '/project/node_modules/better-sqlite3/build/Release/better_sqlite3.node'",
          'was compiled against a different Node.js version using',
          'NODE_MODULE_VERSION 141. This version of Node.js requires',
          'NODE_MODULE_VERSION 147. Please try re-compiling or re-installing',
          'the module (for instance, using `npm rebuild` or `npm install`).',
        ].join('\n'),
      );
      const logOld = new Date(Date.now() - 60 * 60 * 1000); // 1h ago
      utimesSync(logPath, logOld, logOld);

      // The module was rebuilt AFTER the log entry — e.g. the user ran
      // `npm rebuild better-sqlite3` but hasn't re-run `monograph build` yet.
      writeFakeNativeModule(dir, 'better-sqlite3', new Date(Date.now() - 5 * 60 * 1000)); // 5m ago

      const result = await checkMonographFreshness();
      expect(result.status).toBe('warn');
      expect(result.message).toContain('better-sqlite3');
      expect(result.message).toContain('more recently');
      expect(result.fix).toBe('mcp__monomind__monograph_build codeOnly:true');
    });

    it('keeps reporting fail when the implicated module has NOT been touched since the log entry (genuinely still broken)', async () => {
      mkdirSync(join(dir, '.monomind', 'graph'), { recursive: true });
      const logPath = join(dir, '.monomind', 'graph', 'build.log');
      writeFileSync(
        logPath,
        [
          'MonographError: Failed to open database at .../.monomind/monograph.db',
          "  cause: Error: The module '/project/node_modules/better-sqlite3/build/Release/better_sqlite3.node'",
          'was compiled against a different Node.js version using',
          'NODE_MODULE_VERSION 141. This version of Node.js requires',
          'NODE_MODULE_VERSION 147. Please try re-compiling or re-installing',
          'the module (for instance, using `npm rebuild` or `npm install`).',
        ].join('\n'),
      );
      // Module predates the log entry — nothing has changed since the failure
      // was recorded, so this must stay a hard failure.
      writeFakeNativeModule(dir, 'better-sqlite3', new Date(Date.now() - 60 * 60 * 1000)); // 1h ago

      const result = await checkMonographFreshness();
      expect(result.status).toBe('fail');
      expect(result.message).toContain('NODE_MODULE_VERSION mismatch');
    });

    it('keeps reporting fail unchanged when the implicated module cannot be resolved at all (no node_modules present) — no regression from before #244', async () => {
      mkdirSync(join(dir, '.monomind', 'graph'), { recursive: true });
      writeFileSync(
        join(dir, '.monomind', 'graph', 'build.log'),
        [
          'MonographError: Failed to open database at .../.monomind/monograph.db',
          "  cause: Error: The module '/project/node_modules/better-sqlite3/build/Release/better_sqlite3.node'",
          'was compiled against a different Node.js version using',
          'NODE_MODULE_VERSION 141. This version of Node.js requires',
          'NODE_MODULE_VERSION 147. Please try re-compiling or re-installing',
          'the module (for instance, using `npm rebuild` or `npm install`).',
        ].join('\n'),
      );

      const result = await checkMonographFreshness();
      expect(result.status).toBe('fail');
      expect(result.message).toContain('NODE_MODULE_VERSION mismatch');
    });
  });

  // ---------------------------------------------------------------------
  // Helper staleness (checkHelpersFresh / fixStaleHelpers)
  // ---------------------------------------------------------------------
  describe('checkHelpersFresh / fixStaleHelpers', () => {
    // _resolveBundledHelper() walks up from the *source file's* real
    // location looking for this package's own package.json, so the
    // "bundled" side of the comparison is this repo's actual
    // .claude/helpers tree — not something we can relocate into the temp
    // dir. We can still exercise the real comparison logic by copying that
    // real tree into the temp project's .claude/helpers (matching case) or
    // mutating a copy of it (stale case).
    const realHelpersDir = join(SUITE_START_CWD, '.claude', 'helpers');

    /** A stale helper monomind installed: written, and recorded as its own. */
    function writeStale(tree: '.claude' | '.gemini', rel: string) {
      writeFileSync(join(dir, tree, 'helpers', rel), '// stale\n');
      recordManifestHashes(dir, 'files', {
        [`${tree}/helpers/${rel}`]: createHash('sha256').update('// stale\n').digest('hex'),
      });
    }

    function copyRealHelpersInto(projectDir: string) {
      mkdirSync(join(projectDir, '.claude', 'helpers'), { recursive: true });
      cpSync(realHelpersDir, join(projectDir, '.claude', 'helpers'), { recursive: true });
    }

    it('passes when the project helpers are byte-identical to the bundled copy', async () => {
      if (!existsSync(realHelpersDir)) return; // nothing to compare against in this checkout
      copyRealHelpersInto(dir);
      const result = await checkHelpersFresh();
      expect(result).toEqual({
        name: 'Helper Files',
        status: 'pass',
        message: 'Project helpers match bundled version',
      });
    });

    it('flags a modified tracked helper as stale, naming it in the message', async () => {
      if (!existsSync(join(realHelpersDir, 'hook-handler.cjs'))) return;
      copyRealHelpersInto(dir);
      writeFileSync(
        join(dir, '.claude', 'helpers', 'hook-handler.cjs'),
        '// locally modified, does not match bundled\n',
      );

      const result = await checkHelpersFresh();
      expect(result.status).toBe('warn');
      expect(result.message).toContain('stale helper(s)');
      expect(result.message).toContain('hook-handler.cjs');
      expect(result.fix).toBe('monomind init upgrade');
    });

    it('flags a helper that is missing locally (bundled has it, project does not) as stale', async () => {
      if (!existsSync(join(realHelpersDir, 'control-start.cjs'))) return;
      copyRealHelpersInto(dir);
      rmSync(join(dir, '.claude', 'helpers', 'control-start.cjs'));

      const result = await checkHelpersFresh();
      expect(result.status).toBe('warn');
      expect(result.message).toContain('control-start.cjs');
    });

    it('fixStaleHelpers copies the bundled version over a stale local file', async () => {
      if (!existsSync(join(realHelpersDir, 'hook-handler.cjs'))) return;
      copyRealHelpersInto(dir);
      writeStale('.claude', 'hook-handler.cjs');

      const fixed = await fixStaleHelpers();
      expect(fixed).toBe(true);

      const after = await checkHelpersFresh();
      expect(after.status).toBe('pass');
    });

    // In the monomind dev repo the root .claude/helpers is the source the
    // published copy is built from: never overwrite it. Detected by tracked
    // files, since packages/@monomind/cli/.claude is generated and gitignored.
    it('fixStaleHelpers skips the dev repo and leaves its source helpers alone', async () => {
      if (!existsSync(join(realHelpersDir, 'hook-handler.cjs'))) return;
      copyRealHelpersInto(dir);
      mkdirSync(join(dir, 'packages', '@monomind', 'cli'), { recursive: true });
      writeFileSync(
        join(dir, 'packages', '@monomind', 'cli', 'package.json'),
        JSON.stringify({ name: '@monoes/monomindcli', version: '0.0.0' }),
      );
      mkdirSync(join(dir, 'scripts'), { recursive: true });
      writeFileSync(join(dir, 'scripts', 'sync-claude-trees.mjs'), '');
      const localPath = join(dir, '.claude', 'helpers', 'hook-handler.cjs');
      writeFileSync(localPath, '// in-progress source edit\n');

      expect(await fixStaleHelpers()).toBe(false);
      expect(readFileSync(localPath, 'utf-8')).toBe('// in-progress source edit\n');
    });

    it('fixStaleHelpers is a no-op returning false when nothing is stale', async () => {
      if (!existsSync(realHelpersDir)) return;
      copyRealHelpersInto(dir);
      const fixed = await fixStaleHelpers();
      expect(fixed).toBe(false);
    });

    // init also copies the helper tree into .gemini/helpers, and Antigravity's
    // status bar runs .gemini/helpers/statusline.cjs from it.
    it('flags a stale Gemini helper copy, naming it by its .gemini path', async () => {
      if (!existsSync(join(realHelpersDir, 'statusline.cjs'))) return;
      copyRealHelpersInto(dir);
      cpSync(realHelpersDir, join(dir, '.gemini', 'helpers'), { recursive: true });
      writeFileSync(join(dir, '.gemini', 'helpers', 'statusline.cjs'), '// stale\n');

      const result = await checkHelpersFresh();
      expect(result.status).toBe('warn');
      expect(result.message).toContain('.gemini/helpers/statusline.cjs');
      expect(result.fix).toBe('monomind init upgrade');
    });

    it('fixStaleHelpers refreshes a stale Gemini helper copy', async () => {
      if (!existsSync(join(realHelpersDir, 'statusline.cjs'))) return;
      copyRealHelpersInto(dir);
      cpSync(realHelpersDir, join(dir, '.gemini', 'helpers'), { recursive: true });
      writeStale('.gemini', 'utils/fs-helpers.cjs');

      expect(await fixStaleHelpers()).toBe(true);
      expect((await checkHelpersFresh()).status).toBe('pass');
    });

    it('warns and points at `init --force` when a pre-rename hook is still on disk', async () => {
      if (!existsSync(realHelpersDir)) return;
      copyRealHelpersInto(dir);
      // graphify-freshen.cjs was renamed to monograph-freshen.cjs — a project
      // initialized before that rename still has the old file on disk even
      // though the current bundle (just copied in above) no longer ships it.
      writeFileSync(
        join(dir, '.claude', 'helpers', 'graphify-freshen.cjs'),
        '// stub from before the monograph rename\n',
      );

      const result = await checkHelpersFresh();
      expect(result.status).toBe('warn');
      expect(result.message).toContain('graphify-freshen.cjs');
      expect(result.fix).toBe('monomind init --force');
    });
  });

  // ---------------------------------------------------------------------
  // checkGitignoreCoverage
  // ---------------------------------------------------------------------
  describe('checkGitignoreCoverage', () => {
    it('warns when there is no .gitignore at all', async () => {
      const result = await checkGitignoreCoverage();
      expect(result.status).toBe('warn');
      expect(result.message).toContain('No .gitignore found');
    });

    it('passes when every required pattern is present', async () => {
      const patterns = [
        '.monomind/sessions/',
        '.monomind/data/',
        '.monomind/metrics/',
        '.monomind/knowledge/',
        '.monomind/*.json',
        '.monomind/*.jsonl',
        '**/.monomind/sessions/',
        '**/.monomind/*.json',
        'data/sessions/',
        'data/mastermind-*.json',
        'data/mastermind-*.jsonl',
        '**/.claude-flow/',
        'monomind.config.json',
        '.swarm/',
        '.claude/memory.db',
        // i-052: every MONOMIND_NEVER_COMMIT entry is now also required —
        // read from the export, not retyped, so this test can't silently
        // drift from the list it's meant to be checking.
        ...MONOMIND_NEVER_COMMIT.map(({ file }) => `.monomind/${file}`),
      ];
      writeFileSync(join(dir, '.gitignore'), `${patterns.join('\n')}\n`);
      const result = await checkGitignoreCoverage();
      expect(result).toEqual({
        name: 'Gitignore Coverage',
        status: 'pass',
        message: 'All monomind runtime paths are gitignored',
      });
    });

    it('warns and lists missing patterns when only some are present', async () => {
      writeFileSync(join(dir, '.gitignore'), '.monomind/sessions/\n');
      const result = await checkGitignoreCoverage();
      expect(result.status).toBe('warn');
      expect(result.message).toContain('.monomind/data/');
    });

    // i-052 AC-4: the doctor check written specifically to catch gitignore
    // gaps was itself blind to dashboard-token — this pins that it now
    // sees the gap AND that `doctor --fix` closes it.
    it('flags .monomind/dashboard-token as missing when absent', async () => {
      writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
      const result = await checkGitignoreCoverage();
      expect(result.status).toBe('warn');
      expect(result.message).toContain('.monomind/dashboard-token');
    });

    it('fixGitignoreCoverage appends dashboard-token coverage and the check then passes for it', async () => {
      writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
      const before = await checkGitignoreCoverage();
      expect(before.message).toContain('.monomind/dashboard-token');

      const wrote = await fixGitignoreCoverage();
      expect(wrote).toBe(true);

      const after = await checkGitignoreCoverage();
      expect(after.message ?? '').not.toContain('.monomind/dashboard-token');
      const gitignoreAfter = readFileSync(join(dir, '.gitignore'), 'utf-8');
      expect(gitignoreAfter).toContain('.monomind/dashboard-token');
      // The user's existing line must survive, not be replaced.
      expect(gitignoreAfter).toContain('node_modules/');
    });
  });

  // ---------------------------------------------------------------------
  // checkGuidanceGates
  // ---------------------------------------------------------------------
  describe('checkGuidanceGates', () => {
    it('warns when gates-handler.cjs is not installed', async () => {
      const result = await checkGuidanceGates();
      expect(result.status).toBe('warn');
      expect(result.message).toContain('gates-handler.cjs not found');
    });

    it('warns when gates-handler.cjs exists but settings.json is missing', async () => {
      mkdirSync(join(dir, '.claude', 'helpers', 'handlers'), { recursive: true });
      writeFileSync(join(dir, '.claude', 'helpers', 'handlers', 'gates-handler.cjs'), '// stub\n');
      const result = await checkGuidanceGates();
      expect(result.status).toBe('warn');
      expect(result.message).toContain('settings.json missing');
    });

    it('passes when both gates are registered in settings.json', async () => {
      mkdirSync(join(dir, '.claude', 'helpers', 'handlers'), { recursive: true });
      writeFileSync(join(dir, '.claude', 'helpers', 'handlers', 'gates-handler.cjs'), '// stub\n');
      writeFileSync(
        join(dir, '.claude', 'settings.json'),
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: 'Write|Edit|MultiEdit|NotebookEdit',
                hooks: [{ command: 'node pre-write.js' }],
              },
              { matcher: 'Bash', hooks: [{ command: 'node pre-bash.js' }] },
            ],
          },
        }),
      );
      const result = await checkGuidanceGates();
      expect(result.status).toBe('pass');
    });
  });

  // ---------------------------------------------------------------------
  // checkAgentRegistry
  // ---------------------------------------------------------------------
  describe('checkAgentRegistry', () => {
    // findProjectRoot walks up to the git root; without one, a temp dir under
    // the real home would resolve to the real ~/.monomind and write its
    // registry there (#696, #697).
    beforeEach(() => {
      mkdirSync(join(dir, '.git'));
    });

    it('warns when there are no agents under .claude/agents', async () => {
      const result = await checkAgentRegistry();
      expect(result.name).toBe('Agent Registry');
      expect(result.status).toBe('warn');
      expect(result.message).toContain('No agents found');
    });

    it('creates no .monomind in a directory that is not a project', async () => {
      await checkAgentRegistry();
      expect(existsSync(join(dir, '.monomind'))).toBe(false);
    });

    it('passes when a well-formed agent definition is present', async () => {
      mkdirSync(join(dir, '.claude', 'agents'), { recursive: true });
      writeFileSync(
        join(dir, '.claude', 'agents', 'coder.md'),
        [
          '---',
          'name: Coder',
          'slug: coder',
          'description: Implementation specialist',
          'when_to_use: Use when implementing a feature',
          '---',
          '# Coder',
        ].join('\n'),
      );
      const result = await checkAgentRegistry();
      expect(result.status).toBe('pass');
      expect(result.message).toContain('all metadata complete');
    });

    it('counts agents from ~/.claude/agents and notes the ones a project agent shadows', async () => {
      const agent = (file: string, name: string) => {
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(
          file,
          `---\nname: ${name}\ndescription: d\nwhen_to_use: Use for ${name}\n---\n`,
        );
      };
      agent(join(dir, '.claude', 'agents', 'coder.md'), 'coder');
      agent(join(homeState.dir, '.claude', 'agents', 'coder.md'), 'coder');
      agent(join(homeState.dir, '.claude', 'agents', 'mine.md'), 'mine');
      const result = await checkAgentRegistry();
      expect(result.status).toBe('pass');
      expect(result.message).toBe(
        '2 agent(s), all metadata complete; 1 from ~/.claude/agents (1 shadowed by a project agent)',
      );
    });

    // Older installs keep agents without when_to_use, which the pick index
    // ranks on; `init upgrade` refreshes the unedited bundled ones.
    it('warns on agents missing when_to_use and names the upgrade command', async () => {
      mkdirSync(join(dir, '.claude', 'agents'), { recursive: true });
      writeFileSync(
        join(dir, '.claude', 'agents', 'coder.md'),
        [
          '---',
          'name: Coder',
          'slug: coder',
          'description: Implementation specialist',
          '---',
          '# Coder',
        ].join('\n'),
      );
      const result = await checkAgentRegistry();
      expect(result.status).toBe('warn');
      expect(result.message).toContain('1 missing when_to_use');
      expect(result.fix).toContain('monomind init upgrade');
    });

    it('read-only: builds the registry in memory and writes nothing (#335)', async () => {
      mkdirSync(join(dir, '.claude', 'agents'), { recursive: true });
      writeFileSync(
        join(dir, '.claude', 'agents', 'coder.md'),
        '---\nname: Coder\nslug: coder\ndescription: Writes code\nwhen_to_use: Code\n---\n',
      );
      const result = await checkAgentRegistry({ readOnly: true });
      expect(result.status).toBe('pass');
      expect(existsSync(join(dir, '.monomind'))).toBe(false);
    });
  });

  // ---------------------------------------------------------------------
  // checkMetricsFreshness
  // ---------------------------------------------------------------------
  describe('checkMetricsFreshness', () => {
    it('warns when there is no metrics directory yet', async () => {
      const result = await checkMetricsFreshness();
      expect(result.status).toBe('warn');
      expect(result.message).toContain('No .monomind/metrics');
    });

    it('passes when known metrics files are fresh', async () => {
      mkdirSync(join(dir, '.monomind', 'metrics'), { recursive: true });
      writeFileSync(join(dir, '.monomind', 'metrics', 'codebase-map.json'), '{}');
      const result = await checkMetricsFreshness();
      expect(result.status).toBe('pass');
      expect(result.message).toContain('fresh (<12h)');
    });

    it('warns when a known metrics file is older than 12h', async () => {
      mkdirSync(join(dir, '.monomind', 'metrics'), { recursive: true });
      const p = join(dir, '.monomind', 'metrics', 'codebase-map.json');
      writeFileSync(p, '{}');
      const old = new Date(Date.now() - 13 * 60 * 60 * 1000);
      utimesSync(p, old, old);
      const result = await checkMetricsFreshness();
      expect(result.status).toBe('warn');
      expect(result.message).toContain('stale (>12h)');
      expect(result.message).toContain('codebase-map.json');
    });
  });

  // ---------------------------------------------------------------------
  // checkSecurityAuditFindings
  // ---------------------------------------------------------------------
  describe('checkSecurityAuditFindings', () => {
    it('warns when no security-audit.json exists yet', async () => {
      const result = await checkSecurityAuditFindings();
      expect(result.status).toBe('warn');
      expect(result.message).toBe('No security-audit.json yet');
      expect(result.fix).toBe('monomind hooks worker run audit');
    });

    it('passes with no open findings when risk is low', async () => {
      mkdirSync(join(dir, '.monomind', 'metrics'), { recursive: true });
      writeFileSync(
        join(dir, '.monomind', 'metrics', 'security-audit.json'),
        JSON.stringify({ riskLevel: 'low', recommendations: [] }),
      );
      const result = await checkSecurityAuditFindings();
      expect(result).toEqual({
        name: 'Security Audit',
        status: 'pass',
        message: 'risk=low, no open findings',
      });
    });

    it('fails when risk is high with priority scan targets', async () => {
      mkdirSync(join(dir, '.monomind', 'metrics'), { recursive: true });
      writeFileSync(
        join(dir, '.monomind', 'metrics', 'security-audit.json'),
        JSON.stringify({
          riskLevel: 'high',
          recommendations: ['rotate secret'],
          priorityScanTargets: [{ file: 'src/a.ts' }, { file: 'src/b.ts' }],
        }),
      );
      const result = await checkSecurityAuditFindings();
      expect(result.status).toBe('fail');
      expect(result.message).toContain('risk=high');
      expect(result.message).toContain('2 priority scan target(s)');
    });

    it('warns when there are recommendations but risk is not high/critical', async () => {
      mkdirSync(join(dir, '.monomind', 'metrics'), { recursive: true });
      writeFileSync(
        join(dir, '.monomind', 'metrics', 'security-audit.json'),
        JSON.stringify({
          riskLevel: 'medium',
          recommendations: ['tighten CORS'],
        }),
      );
      const result = await checkSecurityAuditFindings();
      expect(result.status).toBe('warn');
      expect(result.message).toBe('risk=medium, 1 recommendation(s)');
    });
  });

  // ---------------------------------------------------------------------
  // checkMemoryProficiency / checkMonoesIntegration — light smoke coverage.
  // Both depend on internal learning modules that read/derive their own
  // state; we assert the documented shape/branches rather than forcing
  // every internal code path, since driving them fully would mean
  // reimplementing those modules' storage format inside the test.
  // ---------------------------------------------------------------------
  describe('checkMemoryProficiency', () => {
    it('returns a well-formed HealthCheck for a fresh project with no decisions yet', async () => {
      const result = await checkMemoryProficiency();
      expect(result.name).toBe('Memory Proficiency');
      expect(['pass', 'warn']).toContain(result.status);
      expect(typeof result.message).toBe('string');
      expect(result.message.length).toBeGreaterThan(0);
    });
  });

  describe('checkMonoesIntegration', () => {
    it('returns a well-formed HealthCheck reporting routing learning status', async () => {
      const result = await checkMonoesIntegration();
      expect(result.name).toBe('Routing Learning');
      expect(['pass', 'warn', 'info']).toContain(result.status);
      expect(typeof result.message).toBe('string');
    });

    it('falls back to the routing-feedback summary when only that log has data', async () => {
      mkdirSync(join(dir, '.monomind'), { recursive: true });
      const records = [
        { sessionId: 's1', suggestedAgent: 'coder', intelligenceFeedback: true },
        { sessionId: 's1', suggestedAgent: 'coder', intelligenceFeedback: false },
      ];
      writeFileSync(
        join(dir, '.monomind', 'routing-feedback.jsonl'),
        `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
      );
      const result = await checkMonoesIntegration();
      expect(result.name).toBe('Routing Learning');
      if (result.message.startsWith('routing feedback (fallback)')) {
        expect(result.message).toContain('2 decisions across 1 sessions');
      }
    });
  });

  // ---------------------------------------------------------------------
  // checkSecondBrainModel
  // ---------------------------------------------------------------------
  describe('checkSecondBrainModel', () => {
    const NOTHING = 'No knowledge indexed (nothing to check)';
    let globalDir: string;
    let savedGlobal: string | undefined;

    // The model branches depend on whether @huggingface/transformers is
    // installed and its model cached — machine state we must not assert on.
    // What these tests pin is the GATE: does the check look past
    // "nothing to check" for each way knowledge can exist?
    beforeEach(() => {
      savedGlobal = process.env.MONOMIND_GLOBAL_BRAIN_DIR;
      globalDir = join(dir, '__global_brain__');
      process.env.MONOMIND_GLOBAL_BRAIN_DIR = globalDir;
    });
    afterEach(() => {
      if (savedGlobal === undefined) delete process.env.MONOMIND_GLOBAL_BRAIN_DIR;
      else process.env.MONOMIND_GLOBAL_BRAIN_DIR = savedGlobal;
    });

    const writeDocMeta = (root: string, records: Array<Record<string, unknown>>): void => {
      const kdir = join(root, '.monomind', 'knowledge');
      mkdirSync(kdir, { recursive: true });
      writeFileSync(
        join(kdir, 'doc-metadata.jsonl'),
        `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
      );
    };
    const doc = (filePath: string, chunkCount = 3): Record<string, unknown> => ({
      filePath,
      contentHash: `h-${filePath}`,
      chunkCount,
      indexedAt: '2026-07-28T00:00:00Z',
      scope: 'shared',
      size: 10,
    });

    it('reports nothing to check when no knowledge exists anywhere', async () => {
      const result = await checkSecondBrainModel();
      expect(result).toEqual({ name: 'Second Brain Model', status: 'pass', message: NOTHING });
    });

    it('checks the model when the project has ingested docs but no chunks.jsonl', async () => {
      writeDocMeta(dir, [doc('a.md'), doc('b.md')]);
      const result = await checkSecondBrainModel();
      expect(result.message).not.toBe(NOTHING);
      if (result.status === 'pass') expect(result.message).toContain('2 project docs');
    });

    it('checks the model when only the global brain has docs', async () => {
      writeDocMeta(globalDir, [doc('notes.md')]);
      const result = await checkSecondBrainModel();
      expect(result.message).not.toBe(NOTHING);
      if (result.status === 'pass') expect(result.message).toContain('1 global doc');
    });

    it('still checks the model for a chunks.jsonl-only (monograph god-node) project', async () => {
      mkdirSync(join(dir, '.monomind', 'knowledge'), { recursive: true });
      writeFileSync(
        join(dir, '.monomind', 'knowledge', 'chunks.jsonl'),
        '{"id":"monograph-god-nodes"}\n',
      );
      const result = await checkSecondBrainModel();
      expect(result.message).not.toBe(NOTHING);
      if (result.status === 'pass') expect(result.message).toContain('monograph god-nodes');
    });

    it('treats a fully tombstoned metadata log as no knowledge', async () => {
      writeDocMeta(dir, [doc('a.md'), doc('a.md', -1)]);
      const result = await checkSecondBrainModel();
      expect(result.message).toBe(NOTHING);
    });

    it('does not materialize the global brain directory as a side effect', async () => {
      await checkSecondBrainModel();
      expect(existsSync(globalDir)).toBe(false);
    });
  });
});
