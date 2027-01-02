#!/usr/bin/env node
/**
 * Publish guard: every workspace dependency of a package being released must
 * already be on npm, or be released in the same run.
 *
 *   node scripts/check-release-deps.mjs [--base <ref>]
 *
 * The release set is what scripts/release-packages.mjs reports: packages whose
 * version differs from the previous release tag. For each of them, every
 * `workspace:` dependency resolves (at pack time) to the version that sibling
 * declares. That version must exist on npm or be in the release set.
 *
 * Why (#780): @monoes/hooks and @monoes/routing were bumped to 2.24.2 on main
 * but never published (npm had 2.24.0). They were not in the 2.29.3 release
 * set, so nothing published them, and the CLI's prepublishOnly pin check
 * waited ~8 minutes for versions that were never coming. This fails fast with
 * the dependency named instead.
 *
 * Skipped when no release tag is reachable. MONOMIND_ALLOW_UNPUBLISHED_PINS=1
 * skips it, matching check-published-pins.mjs.
 *
 *   node scripts/check-release-deps.mjs --preflight
 *
 * The release org's PREFLIGHT, on the machine that runs the release (#789),
 * instead of the registry check: the Claude SDK version the CLI pins
 * (peerDependencies in packages/@monomind/cli/package.json) must be installed
 * in `$MONOMIND_HOME/deps` (default `~/.monomind/deps`), or agent trials and
 * drills fail late; and scripts/generate-claude-trees.mjs --probe --host-only
 * must pass, so a host that cannot run the tree generator is reported before
 * BUILD. Host only: this runs as the publisher in the operator's checkout,
 * whose derived trees the org cannot write and which is not what gets built,
 * and outside the builder's SDK sandbox; BUILD probes its own writes in SRC.
 * Not run by the release workflow, whose runner has no deps cache.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statfsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changedPackages, previousTag, workspaceDeps } from './release-packages.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Every non-private workspace manifest: name, version, directory, workspace: deps. */
export function loadWorkspace(root = repoRoot) {
  const out = new Map();
  const add = (dir) => {
    const file = join(dir, 'package.json');
    if (!existsSync(file)) return;
    const pkg = JSON.parse(readFileSync(file, 'utf8'));
    if (pkg.private || !pkg.name || !pkg.version) return;
    out.set(pkg.name, { name: pkg.name, version: pkg.version, dir, deps: workspaceDeps(pkg) });
  };
  add(root);
  const scopes = join(root, 'packages');
  for (const scope of readdirSync(scopes, { withFileTypes: true })) {
    if (!scope.isDirectory()) continue;
    const scopeDir = join(scopes, scope.name);
    if (existsSync(join(scopeDir, 'package.json'))) add(scopeDir);
    else
      for (const e of readdirSync(scopeDir, { withFileTypes: true }))
        if (e.isDirectory()) add(join(scopeDir, e.name));
  }
  return out;
}

/**
 * Pure check. `workspace` is a Map name -> {name, version, deps},
 * `releaseSet` a list of {name, version}, `isOnNpm(name, version)` the
 * (injectable) registry lookup. Returns one problem per unreleasable dep.
 */
export function findUnpublishedDeps({ workspace, releaseSet, isOnNpm }) {
  const released = new Set(releaseSet.map((p) => `${p.name}@${p.version}`));
  const problems = [];
  for (const rel of releaseSet) {
    const pkg = workspace.get(rel.name);
    for (const depName of pkg?.deps ?? []) {
      const dep = workspace.get(depName);
      if (!dep) continue; // unresolvable names are check-published-pins' job
      if (released.has(`${dep.name}@${dep.version}`) || isOnNpm(dep.name, dep.version)) continue;
      problems.push({ pkg: rel.name, dep: dep.name, version: dep.version });
    }
  }
  return problems;
}

const SDK = '@anthropic-ai/claude-agent-sdk';

/** The SDK version the CLI pins. */
export function claudeSdkPin(root = repoRoot) {
  const cli = JSON.parse(readFileSync(join(root, 'packages/@monomind/cli/package.json'), 'utf8'));
  return cli.peerDependencies?.[SDK];
}

/**
 * Whether the deps cache holds a complete copy of the pinned SDK: the
 * package.json inside `<deps>/@anthropic-ai+claude-agent-sdk@<pin>/` must carry
 * the pin (a directory existing proves nothing, #592). Returns a problem
 * string, or null when it is installed.
 */
export function findClaudeSdkProblem({ pin, env = process.env, home = homedir() }) {
  const deps = join(env.MONOMIND_HOME || join(home, '.monomind'), 'deps');
  const prefix = `${SDK.replace('/', '+')}@`;
  const pj = join(deps, `${prefix}${pin}`, 'node_modules', SDK, 'package.json');
  try {
    if (JSON.parse(readFileSync(pj, 'utf8')).version === pin) return null;
  } catch {
    // missing or unreadable: reported below
  }
  let others = [];
  try {
    others = readdirSync(deps)
      .filter((e) => e.startsWith(prefix) && e !== `${prefix}${pin}`)
      .map((e) => e.slice(prefix.length));
  } catch {
    // no deps dir
  }
  return (
    `${SDK}@${pin} (the CLI's pin) is not installed in ${deps}` +
    (others.length ? ` (found only ${others.join(', ')})` : '') +
    '. Fix: run `monomind deps install` outside any org role.'
  );
}

/**
 * Check that pnpm on PATH is at least `minMajor` (default 10): pnpm 9 fails
 * frozen-lockfile builds against a pnpm 10 lockfile. Returns a problem string,
 * or null when satisfied.
 */
export function findPnpmVersionProblem({ version, error, minMajor = 10 } = {}) {
  if (error) {
    return `pnpm on PATH could not be checked (${error}); release builds require pnpm >= ${minMajor}.`;
  }
  const trimmed = `${version ?? ''}`.trim();
  const match = /^(\d+)\./.exec(trimmed);
  if (!match) {
    return `pnpm --version returned "${trimmed || '(empty)'}"; release builds require pnpm >= ${minMajor}.`;
  }
  const major = Number(match[1]);
  if (major < minMajor) {
    return `pnpm on PATH is ${trimmed} (major version ${major}); release builds require pnpm >= ${minMajor} for frozen-lockfile installs. Fix: put pnpm ${minMajor}+ first on PATH before running the release org.`;
  }
  return null;
}

/**
 * Check that NODE_USE_ENV_PROXY is unset: when set, Node routes test HTTP
 * requests through a proxy and causes test failures. Returns a problem string,
 * or null when unset.
 */
export function findProxyEnvProblem({ env = process.env } = {}) {
  const val = env.NODE_USE_ENV_PROXY;
  if (val === undefined || val === '') return null;
  return `NODE_USE_ENV_PROXY is set (${val}); it breaks test HTTP requests. Fix: unset NODE_USE_ENV_PROXY (or run build/test steps with \`env -u NODE_USE_ENV_PROXY\`).`;
}

/** Minimum absolute free space required on `/tmp` (2 GiB). */
export const MIN_TMP_FREE_BYTES = 2 * 1024 ** 3;

/** Available bytes for unprivileged users on the filesystem holding `dir`. */
export function readAvailableBytes(dir) {
  const st = statfsSync(dir);
  return st.bavail * st.bsize;
}

/**
 * Check that `path` has at least `minBytes` (default 2 GiB) of absolute free
 * space. A percentage cap like `< 50%` fails on large disks that still have
 * hundreds of GB free; release preflight only needs enough free room.
 */
export function findTmpFreeSpaceProblem({
  availableBytes,
  error,
  path = '/tmp',
  minBytes = MIN_TMP_FREE_BYTES,
} = {}) {
  const needGiB = (minBytes / 1024 ** 3).toFixed(2);
  if (error) {
    return `could not check free space on ${path} (${error}); release preflight requires at least ${needGiB} GiB free.`;
  }
  if (
    typeof availableBytes !== 'number' ||
    !Number.isFinite(availableBytes) ||
    availableBytes < 0
  ) {
    return `could not determine free space on ${path}; release preflight requires at least ${needGiB} GiB free.`;
  }
  if (availableBytes < minBytes) {
    const haveGiB = (availableBytes / 1024 ** 3).toFixed(2);
    return `${path} has only ${haveGiB} GiB free; release preflight requires at least ${needGiB} GiB free.`;
  }
  return null;
}

function preflight() {
  const problems = [];
  const pnpmRes = spawnSync('pnpm', ['--version'], { cwd: repoRoot, encoding: 'utf8' });
  const pnpmProblem =
    pnpmRes.status === 0
      ? findPnpmVersionProblem({ version: pnpmRes.stdout })
      : findPnpmVersionProblem({
          error:
            `${pnpmRes.stderr ?? ''}`.trim() || pnpmRes.error?.message || `exit ${pnpmRes.status}`,
        });
  if (pnpmProblem) problems.push(pnpmProblem);
  const proxyProblem = findProxyEnvProblem();
  // Not fatal: the org's sandbox sets it; build/test steps run with `env -u NODE_USE_ENV_PROXY`.
  if (proxyProblem) console.warn(`⚠ ${proxyProblem}`);
  const tmpTarget = process.platform === 'win32' ? tmpdir() : '/tmp';
  let tmpAvail;
  let tmpErr;
  try {
    tmpAvail = readAvailableBytes(tmpTarget);
  } catch (err) {
    tmpErr = err?.message || String(err);
  }
  const tmpProblem = findTmpFreeSpaceProblem({
    availableBytes: tmpAvail,
    error: tmpErr,
    path: tmpTarget,
  });
  if (tmpProblem) problems.push(tmpProblem);
  const sdk = findClaudeSdkProblem({ pin: claudeSdkPin() });
  if (sdk) problems.push(sdk);
  const res = spawnSync(
    process.execPath,
    [join(repoRoot, 'scripts', 'generate-claude-trees.mjs'), '--probe', '--host-only'],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  if (res.status !== 0) {
    const why = `${res.stderr ?? ''}`.trim() || res.error?.message || `exit ${res.status}`;
    problems.push(`scripts/generate-claude-trees.mjs cannot run on this host: ${why}`);
  }
  if (problems.length) {
    console.error('\n✗ release preflight:\n');
    for (const p of problems) console.error(`    ${p}`);
    process.exit(1);
  }
  const tmpGiB = (tmpAvail / 1024 ** 3).toFixed(1);
  console.log(
    `✓ release preflight ok — pnpm ${pnpmRes.stdout.trim()}, NODE_USE_ENV_PROXY checked, ${tmpTarget} ${tmpGiB} GiB free, ${SDK}@${claudeSdkPin()} installed, tree generator runs`,
  );
}

/** Whether name@version is on npm; throws if the registry is unreachable. */
function npmHas(name, version) {
  try {
    const out = execFileSync('npm', ['view', `${name}@${version}`, 'version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.trim() === version;
  } catch (err) {
    const text = `${err.stdout ?? ''}${err.stderr ?? ''}`;
    if (text.includes('E404') || text.includes('404')) return false;
    throw new Error(`could not reach the npm registry for ${name}@${version}`);
  }
}

function main() {
  if (process.argv.includes('--preflight')) return preflight();
  if (process.env.MONOMIND_ALLOW_UNPUBLISHED_PINS === '1') {
    console.log('✓ release-deps check skipped (MONOMIND_ALLOW_UNPUBLISHED_PINS=1)');
    return;
  }
  const i = process.argv.indexOf('--base');
  const base = i > -1 ? process.argv[i + 1] : previousTag();
  if (!base) {
    console.log('✓ release-deps check skipped — no previous v* release tag is reachable');
    return;
  }
  const releaseSet = changedPackages(base);
  const problems = findUnpublishedDeps({
    workspace: loadWorkspace(),
    releaseSet,
    isOnNpm: npmHas,
  });
  if (problems.length) {
    console.error(
      '\n✗ publish blocked: workspace dependencies are neither on npm nor in this release\n',
    );
    for (const p of problems)
      console.error(
        `    ${p.pkg} depends on ${p.dep}@${p.version} — not on npm, not being released`,
      );
    console.error(
      '\n  Fix: publish those versions first, or bump the dependency so it is part of this release.\n',
    );
    process.exit(1);
  }
  console.log(`✓ release-deps check ok — ${releaseSet.length} package(s) in the release set`);
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(`✗ release-deps check: ${err.message}`);
    process.exit(1);
  }
}
