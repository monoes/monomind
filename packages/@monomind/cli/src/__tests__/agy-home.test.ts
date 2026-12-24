/**
 * Unit tests for orgrt/agy-home.ts — dedicated agy_home credential copying
 * into an antigravity role's private HOME (rt-antigravity).
 *
 * Uses temp directories only; never touches the real HOME or macOS keychain.
 */
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGY_HOME_AUTH_FILES,
  AGY_HOME_ENV,
  AGY_OAUTH_TOKEN_FILE,
  formatAgyHomeAudit,
  resolveAgyHome,
  stageAgyHomeAuth,
} from '../orgrt/agy-home.js';
import { buildAgyChildEnv } from '../orgrt/antigravity-runner-helpers.js';
import { RUNTIME_ISOLATION } from '../orgrt/documents/runtime-isolation.js';
import { OrgDefSchema } from '../orgrt/types.js';
import { RoleSchema } from '../orgrt/types-role.js';

describe('agy-home', () => {
  let root: string;
  let fakeRealHome: string;
  let fakeRepo: string;
  let agyHome: string;
  let roleHome: string;

  beforeEach(() => {
    root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'monomind-agy-home-'));
    fakeRealHome = join(root, 'real-home');
    fakeRepo = join(root, 'repo');
    agyHome = join(fakeRealHome, '.monomind', 'auth', 'antigravity');
    roleHome = join(root, 'org-state', 'runner', 'dev', 'rt-antigravity');
    mkdirSync(fakeRealHome, { recursive: true });
    mkdirSync(fakeRepo, { recursive: true });
    mkdirSync(agyHome, { recursive: true });
    mkdirSync(roleHome, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe('resolveAgyHome', () => {
    it('defaults to undefined when unset everywhere', () => {
      expect(resolveAgyHome({ role: {}, def: {}, env: {} })).toBeUndefined();
    });

    it('uses precedence: role.adapter_config.agy_home > def.run_config.agy_home > MONOMIND_AGY_HOME', () => {
      expect(
        resolveAgyHome({
          role: { adapter_config: { agy_home: '/role/agy' } },
          def: { run_config: { agy_home: '/org/agy' } },
          env: { [AGY_HOME_ENV]: '/env/agy' },
        }),
      ).toBe('/role/agy');

      expect(
        resolveAgyHome({
          role: { adapter_config: {} },
          def: { run_config: { agy_home: '/org/agy' } },
          env: { [AGY_HOME_ENV]: '/env/agy' },
        }),
      ).toBe('/org/agy');

      expect(
        resolveAgyHome({
          role: {},
          def: {},
          env: { [AGY_HOME_ENV]: '/env/agy' },
        }),
      ).toBe('/env/agy');
    });

    it('treats blank strings as unset and falls through', () => {
      expect(
        resolveAgyHome({
          role: { adapter_config: { agy_home: '   ' } },
          def: { run_config: { agy_home: '' } },
          env: { [AGY_HOME_ENV]: '  /env/agy  ' },
        }),
      ).toBe('/env/agy');
    });
  });

  describe('schema support', () => {
    it('accepts adapter_config.agy_home on RoleSchema and run_config.agy_home on OrgDefSchema', () => {
      const role = RoleSchema.parse({
        id: 'dev',
        runtime: 'antigravity',
        adapter_config: { agy_home: '/var/lib/agy-auth' },
      });
      expect(role.adapter_config?.agy_home).toBe('/var/lib/agy-auth');

      const org = OrgDefSchema.parse({
        name: 'test-org',
        run_config: { agy_home: '/var/lib/agy-org-auth' },
        roles: [{ id: 'boss' }],
      });
      expect(org.run_config.agy_home).toBe('/var/lib/agy-org-auth');
    });
  });

  describe('stageAgyHomeAuth', () => {
    it('copies only allowlisted token/config files with mode 0600, never symlinks and never the whole .gemini tree', () => {
      const tokenPath = join(agyHome, AGY_OAUTH_TOKEN_FILE);
      const cliSettingsPath = join(agyHome, '.gemini/antigravity-cli/settings.json');
      const geminiSettingsPath = join(agyHome, '.gemini/settings.json');
      const transcriptPath = join(agyHome, '.gemini/antigravity-cli/brain/conv-1/transcript.jsonl');
      const extraSecretPath = join(agyHome, '.gemini/unrelated-secret.txt');

      mkdirSync(join(agyHome, '.gemini/antigravity-cli/brain/conv-1'), { recursive: true });
      writeFileSync(tokenPath, 'SUPER_SECRET_OAUTH_TOKEN_VALUE', { mode: 0o644 });
      chmodSync(tokenPath, 0o644);
      writeFileSync(cliSettingsPath, '{"theme":"dark"}', { mode: 0o644 });
      writeFileSync(geminiSettingsPath, '{"statusLine":false}', { mode: 0o644 });
      writeFileSync(transcriptPath, '{"event":"secret-transcript"}\n');
      writeFileSync(extraSecretPath, 'do-not-copy');

      const res = stageAgyHomeAuth({
        agyHome,
        roleHome,
        realHome: fakeRealHome,
        repoRoot: fakeRepo,
      });

      expect(res.copied).toEqual([...AGY_HOME_AUTH_FILES]);
      expect(res.missing).toEqual([]);

      for (const rel of AGY_HOME_AUTH_FILES) {
        const dest = join(roleHome, rel);
        const st = lstatSync(dest);
        expect(st.isSymbolicLink()).toBe(false);
        expect(st.isFile()).toBe(true);
        if (process.platform !== 'win32') {
          expect(statSync(dest).mode & 0o777).toBe(0o600);
        }
      }

      expect(readFileSync(join(roleHome, AGY_OAUTH_TOKEN_FILE), 'utf8')).toBe(
        'SUPER_SECRET_OAUTH_TOKEN_VALUE',
      );
      expect(
        existsSync(join(roleHome, '.gemini/antigravity-cli/brain/conv-1/transcript.jsonl')),
      ).toBe(false);
      expect(existsSync(join(roleHome, '.gemini/unrelated-secret.txt'))).toBe(false);

      // Audit log lists filenames copied, never file contents.
      const msg = formatAgyHomeAudit(res);
      expect(msg).toContain(AGY_OAUTH_TOKEN_FILE);
      expect(msg).not.toContain('SUPER_SECRET_OAUTH_TOKEN_VALUE');
    });

    it('expands leading ~/ against realHome for a dedicated subdirectory', () => {
      mkdirSync(join(agyHome, '.gemini/antigravity-cli'), { recursive: true });
      writeFileSync(join(agyHome, AGY_OAUTH_TOKEN_FILE), 'tok-tilde');

      const res = stageAgyHomeAuth({
        agyHome: '~/.monomind/auth/antigravity',
        roleHome,
        realHome: fakeRealHome,
        repoRoot: fakeRepo,
      });

      expect(res.copied).toEqual([AGY_OAUTH_TOKEN_FILE]);
      expect(readFileSync(join(roleHome, AGY_OAUTH_TOKEN_FILE), 'utf8')).toBe('tok-tilde');
    });

    it('refuses a path that is the real HOME (direct, tilde, or symlink)', () => {
      expect(() =>
        stageAgyHomeAuth({
          agyHome: fakeRealHome,
          roleHome,
          realHome: fakeRealHome,
          repoRoot: fakeRepo,
        }),
      ).toThrow(/real HOME/i);

      expect(() =>
        stageAgyHomeAuth({
          agyHome: '~',
          roleHome,
          realHome: fakeRealHome,
          repoRoot: fakeRepo,
        }),
      ).toThrow(/real HOME/i);

      const linkToHome = join(root, 'link-to-home');
      symlinkSync(fakeRealHome, linkToHome);
      expect(() =>
        stageAgyHomeAuth({
          agyHome: linkToHome,
          roleHome,
          realHome: fakeRealHome,
          repoRoot: fakeRepo,
        }),
      ).toThrow(/real HOME/i);
    });

    it('refuses a path that is the real ~/.gemini directory or inside it', () => {
      const realGemini = join(fakeRealHome, '.gemini');
      mkdirSync(realGemini, { recursive: true });
      expect(() =>
        stageAgyHomeAuth({
          agyHome: realGemini,
          roleHome,
          realHome: fakeRealHome,
          repoRoot: fakeRepo,
        }),
      ).toThrow(/\.gemini/i);
    });

    it('refuses a path that is the repo root or inside the repo (or cwd)', () => {
      const insideRepo = join(fakeRepo, '.agy-auth');
      mkdirSync(insideRepo, { recursive: true });

      expect(() =>
        stageAgyHomeAuth({
          agyHome: fakeRepo,
          roleHome,
          realHome: fakeRealHome,
          repoRoot: fakeRepo,
        }),
      ).toThrow(/repository|repo/i);

      expect(() =>
        stageAgyHomeAuth({
          agyHome: insideRepo,
          roleHome,
          realHome: fakeRealHome,
          repoRoot: fakeRepo,
        }),
      ).toThrow(/repository|repo/i);

      const worktree = join(root, 'wt');
      const insideWt = join(worktree, 'creds');
      mkdirSync(insideWt, { recursive: true });
      expect(() =>
        stageAgyHomeAuth({
          agyHome: insideWt,
          roleHome,
          realHome: fakeRealHome,
          repoRoot: fakeRepo,
          cwd: worktree,
        }),
      ).toThrow(/repository|repo|working directory/i);
    });

    it('refuses a symlinked token file or symlinked .gemini directory escaping agy_home', () => {
      const realToken = join(
        fakeRealHome,
        '.gemini/antigravity-cli/antigravity-oauth-token-unified',
      );
      mkdirSync(join(fakeRealHome, '.gemini/antigravity-cli'), { recursive: true });
      writeFileSync(realToken, 'real-home-secret');

      // Direct file symlink inside agyHome
      mkdirSync(join(agyHome, '.gemini/antigravity-cli'), { recursive: true });
      symlinkSync(realToken, join(agyHome, AGY_OAUTH_TOKEN_FILE));
      expect(() =>
        stageAgyHomeAuth({
          agyHome,
          roleHome,
          realHome: fakeRealHome,
          repoRoot: fakeRepo,
        }),
      ).toThrow(/symlink/i);

      // Intermediate directory symlink escaping agyHome
      const agyHome2 = join(root, 'agy-home-escape');
      mkdirSync(agyHome2, { recursive: true });
      symlinkSync(join(fakeRealHome, '.gemini'), join(agyHome2, '.gemini'));
      expect(() =>
        stageAgyHomeAuth({
          agyHome: agyHome2,
          roleHome,
          realHome: fakeRealHome,
          repoRoot: fakeRepo,
        }),
      ).toThrow(/escapes/i);
    });

    it('refuses relative paths and non-existent directories', () => {
      expect(() =>
        stageAgyHomeAuth({
          agyHome: 'relative/agy-home',
          roleHome,
          realHome: fakeRealHome,
          repoRoot: fakeRepo,
        }),
      ).toThrow(/absolute/i);

      expect(() =>
        stageAgyHomeAuth({
          agyHome: join(root, 'does-not-exist'),
          roleHome,
          realHome: fakeRealHome,
          repoRoot: fakeRepo,
        }),
      ).toThrow(/does not exist|not a directory/i);
    });

    it('refuses writing into the real HOME as roleHome', () => {
      mkdirSync(join(agyHome, '.gemini/antigravity-cli'), { recursive: true });
      writeFileSync(join(agyHome, AGY_OAUTH_TOKEN_FILE), 'tok');
      expect(() =>
        stageAgyHomeAuth({
          agyHome,
          roleHome: fakeRealHome,
          realHome: fakeRealHome,
          repoRoot: fakeRepo,
        }),
      ).toThrow(/real HOME/i);
    });
  });

  // The role can write its own HOME, and the copy runs unmasked in the host.
  describe('a role HOME the role has tampered with', () => {
    const stage = () =>
      stageAgyHomeAuth({ agyHome, roleHome, realHome: fakeRealHome, repoRoot: fakeRepo });
    let outside: string;

    beforeEach(() => {
      outside = join(root, 'outside');
      mkdirSync(outside, { recursive: true });
      mkdirSync(join(agyHome, '.gemini/antigravity-cli'), { recursive: true });
      writeFileSync(join(agyHome, AGY_OAUTH_TOKEN_FILE), 'tok');
    });

    it.each(['.gemini', '.gemini/antigravity-cli'])(
      'never writes through a symlinked %s',
      (rel) => {
        mkdirSync(join(roleHome, rel, '..'), { recursive: true });
        symlinkSync(outside, join(roleHome, rel));
        expect(stage).toThrow(/role HOME/i);
        expect(readdirSync(outside)).toEqual([]);
      },
    );

    it('never writes through a symlinked role HOME', () => {
      rmSync(roleHome, { recursive: true });
      symlinkSync(outside, roleHome);
      expect(stage).toThrow(/role HOME/i);
      expect(readdirSync(outside)).toEqual([]);
    });

    it.each(['symlink', 'hard link'])('replaces a %s at the token path', (kind) => {
      const victim = join(outside, 'victim');
      writeFileSync(victim, 'untouched');
      const dest = join(roleHome, AGY_OAUTH_TOKEN_FILE);
      mkdirSync(join(dest, '..'), { recursive: true });
      (kind === 'symlink' ? symlinkSync : linkSync)(victim, dest);
      stage();
      expect(readFileSync(victim, 'utf8')).toBe('untouched');
      expect(readFileSync(dest, 'utf8')).toBe('tok');
    });
  });

  // macOS volumes are usually case-insensitive: another spelling is the same directory.
  it('refuses the real HOME spelled in another case', () => {
    const upper = join(root, 'REAL-HOME');
    if (!existsSync(upper)) return; // case-sensitive filesystem
    expect(() => stageAgyHomeAuth({ agyHome: upper, roleHome, realHome: fakeRealHome })).toThrow(
      /real HOME/i,
    );
  });

  describe('runtime-isolation antigravity note (Linux D-Bus mask claim)', () => {
    it('documents file-based OAuth token + agy_home and that Linux mask blocks D-Bus', () => {
      const note = RUNTIME_ISOLATION.antigravity.note ?? '';
      expect(note).toMatch(/antigravity-oauth-token-unified|agy_home|MONOMIND_AGY_HOME/);
      expect(note).toMatch(/D-Bus|DBUS_SESSION_BUS_ADDRESS/i);
    });
  });

  describe('buildAgyChildEnv', () => {
    it('strips MONOMIND_AGY_HOME so the child process does not see the host credential source path', () => {
      const env = buildAgyChildEnv(
        { PATH: '/usr/bin', [AGY_HOME_ENV]: '/host/agy-auth' },
        { HOME: '/role/rt-antigravity', [AGY_HOME_ENV]: '/host/agy-auth' },
      );
      expect(env.HOME).toBe('/role/rt-antigravity');
      expect(env[AGY_HOME_ENV]).toBeUndefined();
    });
  });
});
