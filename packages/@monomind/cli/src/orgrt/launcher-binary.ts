// packages/@monomind/cli/src/orgrt/launcher-binary.ts
/**
 * `codex` and `agy` on a mise machine are launcher scripts:
 *
 *   mise use -g --quiet "<tool>" || exit 1
 *   exec mise x "<tool>" -- "<exe>" "$@"
 *
 * `mise use -g` writes ~/.config/mise/config.toml on every start, so a role run
 * with a read-only HOME dies before the model starts ("mise ERROR Read-only file
 * system"); `agent test` runs outside the role sandbox and does not see it. The
 * runners run the real binary `mise which <exe>` names instead, which only reads.
 * Anything that is not such a launcher, or whose real binary cannot be found, is
 * returned as it came.
 *
 * Windows has no mise launchers, but it has a worse problem: an npm global
 * install puts only `<name>.cmd` / `.ps1` shims on PATH, and spawning a bare
 * name without a shell cannot run those (ENOENT). `windowsBinary` resolves the
 * bare name to a real `.exe` instead (never a shell: prompts would need quoting).
 */
import { execFileSync } from 'node:child_process';
import { accessSync, closeSync, constants, existsSync, openSync, readSync } from 'node:fs';
import { delimiter, join } from 'node:path';

const LAUNCHER = /\bmise use -g\b[\s\S]*\bexec mise x "[^"]+" -- "([^"]+)"/;
const answers = new Map<string, string>();

const executable = (p: string): boolean => {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

function find(bin: string, env: NodeJS.ProcessEnv): string | null {
  if (bin.includes('/')) return executable(bin) ? bin : null;
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir && executable(join(dir, bin))) return join(dir, bin);
  }
  return null;
}

/** The first 2 KB of a file: enough to recognise a script, never a whole binary. */
function head(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(2048);
    return buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** The platform the codex npm package ships its native binary for (bin/codex.js). */
const CODEX_WIN32_TARGETS: Record<string, [pkg: string, triple: string]> = {
  x64: ['codex-win32-x64', 'x86_64-pc-windows-msvc'],
  arm64: ['codex-win32-arm64', 'aarch64-pc-windows-msvc'],
};

/** Where `npm i -g @openai/codex` put the native codex.exe, next to its `codex.cmd` shim. */
function codexNative(shimDir: string, arch: string): string | null {
  const target = CODEX_WIN32_TARGETS[arch];
  if (!target) return null;
  const [pkg, triple] = target;
  const exe = (root: string): string => join(root, 'vendor', triple, 'bin', 'codex.exe');
  const codexRoot = join(shimDir, 'node_modules', '@openai', 'codex');
  const candidates = [
    exe(join(codexRoot, 'node_modules', '@openai', pkg)),
    exe(join(shimDir, 'node_modules', '@openai', pkg)),
    exe(codexRoot),
  ];
  return candidates.find((c) => existsSync(c)) ?? null;
}

/**
 * Windows, bare name: a real `<bin>.exe` on PATH wins; otherwise a `codex.cmd`
 * npm shim is traced to the native codex.exe the package ships. Else `bin`.
 */
function windowsBinary(bin: string, env: NodeJS.ProcessEnv, arch: string): string {
  if (/[\\/]/.test(bin) || /\.[A-Za-z0-9]+$/.test(bin)) return bin;
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    if (existsSync(join(dir, `${bin}.exe`))) return join(dir, `${bin}.exe`);
    if (bin === 'codex' && existsSync(join(dir, 'codex.cmd'))) {
      const native = codexNative(dir, arch);
      if (native) return native;
    }
  }
  return bin;
}

/** `bin`, or the real binary behind it when `bin` is a mise launcher (win32: its `.exe`). */
export function realBinary(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  host: { platform: string; arch: string } = process,
): string {
  if (host.platform === 'win32') return windowsBinary(bin, env, host.arch);
  const path = find(bin, env);
  if (!path) return bin;
  const key = `${path}\0${env.PATH ?? ''}`;
  const known = answers.get(key);
  if (known !== undefined) return known;
  let answer = bin;
  try {
    const launcher = LAUNCHER.exec(head(path));
    const mise = launcher ? find('mise', env) : null;
    if (launcher && mise) {
      const real = execFileSync(mise, ['which', launcher[1]], {
        env,
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (real && executable(real)) answer = real;
    }
  } catch {
    /* keep the launcher: the runner will report what it does */
  }
  answers.set(key, answer);
  return answer;
}
