#!/usr/bin/env node
/**
 * Lists the publishable packages whose declared version differs from the one
 * at the previous release tag, in publish order: every package after the
 * workspace packages it depends on (its tarball pins them), so siblings come
 * before the CLI and the CLI before the umbrella. Fails on a dependency cycle.
 *
 *   node scripts/release-packages.mjs [--base <ref>] [--json]
 *
 * The base is the newest `v*` tag that is an ancestor of HEAD, does not point
 * at HEAD, and whose version of the umbrella package is on npm: a tag whose
 * publish failed released nothing (#855). --base overrides it and skips the
 * registry. With no base, or no answer from the registry, the script fails
 * rather than guess, since a wrong base publishes the wrong set.
 * Used by .github/workflows/release.yml.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const gitAt = (cwd, ...a) =>
  execFileSync('git', a, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
const git = (...a) => gitAt(repoRoot, ...a);

const CLI = '@monoes/monomindcli';
const UMBRELLA = 'monomind';

function manifestDirs() {
  const dirs = ['.'];
  const scopes = join(repoRoot, 'packages');
  for (const scope of readdirSync(scopes, { withFileTypes: true })) {
    if (!scope.isDirectory()) continue;
    const scopeDir = join('packages', scope.name);
    if (existsSync(join(repoRoot, scopeDir, 'package.json'))) dirs.push(scopeDir);
    else
      for (const e of readdirSync(join(repoRoot, scopeDir), { withFileTypes: true }))
        if (e.isDirectory()) dirs.push(join(scopeDir, e.name));
  }
  return dirs;
}

/** The versions of `name` on npm; throws when npm cannot answer. */
export function npmPublishedVersions(name = UMBRELLA, exec = execFileSync) {
  try {
    const out = exec('npm', ['view', name, 'versions', '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return new Set([JSON.parse(out)].flat());
  } catch (err) {
    const why = `${err.stderr ?? ''}`.trim().split('\n')[0] || err.message;
    throw new Error(
      `could not read the versions of ${name} from the npm registry (${why}). Retry, or pass --base <ref>.`,
    );
  }
}

export function previousTag({ root = repoRoot, fetchPublished = npmPublishedVersions } = {}) {
  const head = gitAt(root, 'rev-parse', 'HEAD');
  const tags = gitAt(root, 'tag', '--merged', 'HEAD', '--sort=-v:refname', '--list', 'v[0-9]*')
    .split('\n')
    .filter(Boolean);
  let published;
  for (const tag of tags) {
    if (gitAt(root, 'rev-parse', `${tag}^{commit}`) === head) continue;
    published ??= fetchPublished();
    if (published.has(tag.slice(1))) return tag;
    console.error(`skipping tag ${tag}: ${UMBRELLA}@${tag.slice(1)} is not on npm`);
  }
  return null;
}

/** The workspace packages a manifest depends on: what `pnpm publish` pins in its tarball and a
 *  consumer installs. devDependencies are not installed by a consumer. */
export function workspaceDeps(pkg) {
  return ['dependencies', 'optionalDependencies', 'peerDependencies']
    .flatMap((key) => Object.entries(pkg[key] ?? {}))
    .filter(([, spec]) => typeof spec === 'string' && spec.startsWith('workspace:'))
    .map(([name]) => name);
}

const rank = (name) => (name === UMBRELLA ? 2 : name === CLI ? 1 : 0);
const byRankThenName = (a, b) => rank(a) - rank(b) || a.localeCompare(b, 'en');

/** One cycle in `waiting` (name -> unpublished deps), where every name waits on another. */
function describeCycle(waiting) {
  const path = [[...waiting.keys()].sort(byRankThenName)[0]];
  for (;;) {
    const next = waiting
      .get(path.at(-1))
      .filter((dep) => waiting.has(dep))
      .sort(byRankThenName)[0];
    const seen = path.indexOf(next);
    path.push(next);
    if (seen > -1) return path.slice(seen).join(' -> ');
  }
}

/**
 * The names of `manifests` ({name, deps}) with every package after those it depends on. Of the
 * packages ready at the same time, siblings go before the CLI and the umbrella, then by name, so
 * the order does not depend on the order given. Throws on a cycle: it has no publish order.
 */
export function publishOrder(manifests) {
  const waiting = new Map(manifests.map((m) => [m.name, m.deps]));
  const order = [];
  while (waiting.size) {
    const [next] = [...waiting.keys()]
      .filter((name) => !waiting.get(name).some((dep) => waiting.has(dep)))
      .sort(byRankThenName);
    if (!next)
      throw new Error(
        `workspace dependency cycle: ${describeCycle(waiting)}. No package in it can be published first.`,
      );
    waiting.delete(next);
    order.push(next);
  }
  return order;
}

export function changedPackages(base) {
  const out = [];
  const manifests = []; // the whole workspace: an order can pass through an unchanged package
  for (const dir of manifestDirs()) {
    const file = join(repoRoot, dir, 'package.json');
    if (!existsSync(file)) continue;
    const pkg = JSON.parse(readFileSync(file, 'utf8'));
    if (pkg.private || !pkg.name || !pkg.version) continue;
    manifests.push({ name: pkg.name, deps: workspaceDeps(pkg) });
    let before = null;
    try {
      before = JSON.parse(
        git('show', `${base}:${dir === '.' ? '' : `${dir}/`}package.json`),
      ).version;
    } catch {
      /* new package: absent at base */
    }
    if (before !== pkg.version)
      out.push({ name: pkg.name, dir, version: pkg.version, previous: before });
  }
  const order = publishOrder(manifests);
  return out.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
}

function main() {
  const i = process.argv.indexOf('--base');
  let base;
  try {
    base = i > -1 ? process.argv[i + 1] : previousTag();
  } catch (err) {
    console.error(`✗ ${err.message}`);
    process.exit(1);
  }
  if (!base) {
    console.error(
      '✗ no previous published v* release tag is reachable (shallow clone, or the first tagged release). Pass --base <ref>.',
    );
    process.exit(1);
  }
  let pkgs;
  try {
    pkgs = changedPackages(base);
  } catch (err) {
    console.error(`✗ ${err.message}`);
    process.exit(1);
  }
  if (process.argv.includes('--json')) console.log(JSON.stringify(pkgs));
  else {
    console.log(`packages changed since ${base}:`);
    for (const p of pkgs)
      console.log(`  ${p.name}  ${p.previous ?? '(new)'} -> ${p.version}  [${p.dir}]`);
    if (!pkgs.length) console.log('  (none)');
  }
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) main();
