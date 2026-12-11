#!/usr/bin/env node
/**
 * Publish guard: a workspace package whose shipped source changed since its
 * version was last set must be bumped, or the change never reaches anyone.
 *
 * ## The failure this pins
 *
 * The 2.11.4 release shipped a monograph fix that users could not get. The fix
 * was merged, tagged, and present in `packages/@monomind/monograph`, but that
 * package's version stayed at 1.6.4 — the version already on npm from five
 * days earlier. Only the CLI and the umbrella were bumped and published.
 *
 * Nothing looked wrong: CI was green, the tag contained the commit, and
 * `npm view monomind version` reported the new release. But every sibling
 * package is pinned as `workspace:*`, which pnpm rewrites at pack time to the
 * version that package currently declares. A package whose version did not
 * change therefore resolves to the tarball already on npm, and the published
 * CLI silently depends on the OLD build. The installed tree had no trace of
 * the fix, and the bug it fixed reproduced exactly as before the release.
 *
 * ## How "since its version was set" is decided
 *
 * A commit set the version when it declares it and none of its parents does,
 * merge commits included. The shipped files at HEAD are then compared, as trees,
 * with those in that commit: a change brought by a later commit, a merge or a
 * conflict resolution shows up, and one that was reverted does not. What a merge
 * that sets the version holds is part of that version.
 *
 * ## What counts as "shipped source"
 *
 * Anything under the package that is not a test, a vitest config, a markdown
 * file or the LICENSE file (adding or editing it changes no behaviour a consumer
 * can observe, and it must not force a version nobody can publish). Tests and their config do not reach a consumer (no package lists
 * `vitest.config.*` in `files`), and a doc-only change does not need a
 * release. `package-lock.json` is left out too: npm never packs it.
 * The exclusions are deliberately narrow: if a change touches
 * shipped code at all, it needs a version.
 *
 * ## A bump must also be the right SIZE (#636)
 *
 * Release 2.24.0 forced eight sub-packages onto the release number (monofence-ai 1.0.7 -> 2.24.0,
 * monobrowse 1.0.30 -> 2.24.0, ...) because the PREP brief said "bump every publishable package.json".
 * Each of those carries its own semver line, the check above only asks that a version MOVED, and a published
 * version cannot be taken back. So a sub-package whose MAJOR version rises since the last release tag must
 * have a breaking commit (`type(scope)!:` subject or a `BREAKING CHANGE:` footer) touching it in that
 * range. Skipped when no release tag is reachable (shallow clone). MONOMIND_ALLOW_MAJOR_BUMP=1 skips it.
 *
 * ## Escape hatch
 *
 * MONOMIND_ALLOW_STALE_PACKAGES=1 skips the check, for the case where a
 * package genuinely has no consumer-visible change (a comment, a rename in a
 * file that does not ship). Prefer bumping: a patch release costs nothing and
 * a missed one costs a whole release cycle, as it did here.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const gitIn = (root, ...args) =>
  execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024, // historyOf() prints a line per commit
  });

/** The CLI and the umbrella are bumped by every release and their versions are
 *  kept equal by check-publish-versions.mjs, so between releases they always
 *  carry unpublished commits — that is the normal state, not a mistake, and
 *  flagging it would turn this guard red on every merge. The guard is for the
 *  siblings nothing bumps automatically, which is how the monograph fix in
 *  2.11.4 went out unpublished. */
const RELEASE_VERSIONED = new Set(['monomind', '@monoes/monomindcli']);

/** Every non-private package under packages/, found rather than listed, so a
 *  new package is covered the day it is added. The umbrella at the repo root
 *  is left to check-publish-versions.mjs, which owns the release version. */
function publishablePackages(root = repoRoot) {
  const out = [];
  const scopes = join(root, 'packages');
  for (const scope of readdirSync(scopes, { withFileTypes: true })) {
    if (!scope.isDirectory()) continue;
    const scopeDir = join(scopes, scope.name);
    const manifest = join(scopeDir, 'package.json');
    // packages/<name>/ as well as packages/<scope>/<name>/
    const candidates = existsSync(manifest)
      ? [scopeDir]
      : readdirSync(scopeDir, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => join(scopeDir, e.name));
    for (const dir of candidates) {
      const file = join(dir, 'package.json');
      if (!existsSync(file)) continue;
      const pkg = JSON.parse(readFileSync(file, 'utf8'));
      if (pkg.private || !pkg.name || !pkg.version) continue;
      if (RELEASE_VERSIONED.has(pkg.name)) continue;
      out.push({ ...pkg, dir: dir.slice(root.length + 1) });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Manifest keys a consumer actually resolves. A commit that only reorders
 *  scripts, drops a dead overrides block or edits devDependencies changes the
 *  tarball but nothing anyone installs, and flagging those would train people
 *  to reach for the escape hatch. */
const CONSUMER_KEYS = [
  'name',
  'version',
  'dependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'optionalDependencies',
  'bin',
  'main',
  'module',
  'types',
  'exports',
  'files',
  'engines',
  'os',
  'cpu',
];

/** Did the package manifest change between two revisions in a way a consumer sees? */
function manifestMattersBetween(root, from, to, dir) {
  const at = (rev) => {
    try {
      return JSON.parse(gitIn(root, 'show', `${rev}:${dir}/package.json`));
    } catch {
      return null; // added or removed — treat as material
    }
  };
  const before = at(from);
  const after = at(to);
  if (!before || !after) return true;
  return CONSUMER_KEYS.some(
    (k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null),
  );
}

/** Every commit reachable from HEAD, as sha -> parent shas. */
function historyOf(root) {
  const lines = gitIn(root, 'rev-list', '--parents', 'HEAD').trim().split('\n');
  return new Map(lines.map((line) => line.split(' ')).map(([sha, ...up]) => [sha, up]));
}

/** The manifest blob of `dir` in each commit of `history` that has one, read in one git call. */
function manifestBlobs(root, dir, history) {
  const shas = [...history.keys()];
  // One answer line per request, in order: "<blob> blob <size>", or "<request> missing".
  const answers = execFileSync('git', ['cat-file', '--batch-check'], {
    cwd: root,
    encoding: 'utf8',
    input: shas.map((sha) => `${sha}:${dir}/package.json\n`).join(''),
    maxBuffer: 256 * 1024 * 1024,
  }).split('\n');
  const blobs = new Map();
  shas.forEach((sha, i) => {
    const [blob, type] = answers[i].split(' ');
    if (type === 'blob') blobs.set(sha, blob);
  });
  return blobs;
}

/**
 * The commits that set the version `dir` declares at HEAD: walking back from HEAD through commits
 * that declare it, those none of whose parents does. A merge commit counts like any other, so a
 * number picked while resolving a conflict is found (`git log -S` shows no diff for a merge, found
 * nothing and skipped the package). There are several when branches set the same number apart.
 * Empty when HEAD does not declare it (not committed yet). In a shallow clone the boundary commit
 * has no parents and so counts.
 */
export function commitsThatSetVersion(root, dir, version, history = historyOf(root)) {
  const blobs = manifestBlobs(root, dir, history);
  const verdicts = new Map();
  const declares = (sha) => {
    const blob = blobs.get(sha);
    if (!blob) return false;
    if (!verdicts.has(blob)) {
      let found;
      try {
        found = JSON.parse(gitIn(root, 'cat-file', 'blob', blob)).version;
      } catch {
        /* a manifest that does not parse declares nothing */
      }
      verdicts.set(blob, found === version);
    }
    return verdicts.get(blob);
  };

  const head = gitIn(root, 'rev-parse', 'HEAD').trim();
  const queue = declares(head) ? [head] : [];
  const seen = new Set(queue);
  const setters = [];
  while (queue.length) {
    const sha = queue.pop();
    const earlier = (history.get(sha) ?? []).filter(declares);
    if (!earlier.length) setters.push(sha);
    for (const parent of earlier) {
      if (seen.has(parent)) continue;
      seen.add(parent);
      queue.push(parent);
    }
  }
  return setters.sort();
}

/** The pathspec of a package's shipped source. */
const shippedPaths = (dir) => [
  dir,
  `:(exclude)${dir}/**/__tests__/**`,
  `:(exclude)${dir}/**/*.test.ts`,
  `:(exclude)${dir}/**/*.test.mjs`,
  `:(exclude)${dir}/**/*.md`,
  `:(exclude)${dir}/*.md`,
  `:(exclude)${dir}/LICENSE`,
  `:(exclude)${dir}/package-lock.json`,
  `:(exclude)${dir}/__tests__/**`,
  `:(exclude)${dir}/vitest.config.*`,
];

/** Shipped files that differ between `since` and HEAD. The two trees are compared, so it does not
 *  matter whether a commit, a merge or a conflict resolution made the difference. */
function shippedFilesChanged(root, dir, since) {
  const out = gitIn(
    root,
    'diff',
    '--name-only',
    '--no-renames',
    since,
    'HEAD',
    '--',
    ...shippedPaths(dir),
  ).trim();
  const files = out ? out.split('\n') : [];
  const onlyManifest = files.length === 1 && files[0] === `${dir}/package.json`;
  return onlyManifest && !manifestMattersBetween(root, since, 'HEAD', dir) ? [] : files;
}

/** The commits after `since` that touched shipped files, newest first, to name in the report. */
function shippedCommitsSince(root, dir, since) {
  const range = `${since}..HEAD`;
  const out = gitIn(root, 'log', '--format=%h %s', range, '--', ...shippedPaths(dir)).trim();
  const commits = out ? out.split('\n') : [];
  return commits.filter((line) => {
    const sha = line.split(' ', 1)[0];
    // For a merge, git lists only the files that differ from every parent.
    const files = gitIn(root, 'show', '--format=', '--name-only', sha, '--', dir)
      .trim()
      .split('\n')
      .filter(Boolean);
    const onlyManifest = files.every((f) => f === `${dir}/package.json`);
    return !onlyManifest || manifestMattersBetween(root, `${sha}^`, sha, dir);
  });
}

/** Packages whose shipped files at HEAD differ from those in a commit that set their version. */
export function stalePackages(root = repoRoot) {
  const history = historyOf(root);
  const stale = [];
  for (const pkg of publishablePackages(root)) {
    // Every setter must match: which of them the version was published from is not known.
    for (const since of commitsThatSetVersion(root, pkg.dir, pkg.version, history)) {
      const files = shippedFilesChanged(root, pkg.dir, since);
      if (!files.length) continue;
      stale.push({ pkg, since, files, changes: shippedCommitsSince(root, pkg.dir, since) });
      break;
    }
  }
  return stale;
}

/** One flagged package, worded as what this guard actually knows: the declared
 *  version, the commit that set it, and the shipped-file commits that landed
 *  after. It does NOT know whether that version is on npm — nothing here
 *  contacts the registry, and a check that blocks a build should not start —
 *  so it says the status is unknown instead of asserting it. The old wording
 *  ("… is still 1.0.20, which is already on npm …") asserted it anyway, and
 *  was wrong the first time it mattered: @monoes/monobrowse 1.0.20 had never
 *  been published, npm was on 1.0.19. */
export function formatStaleEntry({ pkg, since, changes, files = [] }) {
  const declared = `    ${pkg.name} declares ${pkg.version} (set in ${since.slice(0, 9)}), and`;
  // No commit to name (a merge kept one side whole): name the files instead.
  const items = changes.length ? changes : files;
  const lines = changes.length
    ? [`${declared} ${changes.length} commit(s)`, '    have touched its shipped files since:']
    : [`${declared} ${files.length} shipped file(s)`, '    differ from that commit:'];
  for (const line of items.slice(0, 5)) lines.push(`        ${line}`);
  if (items.length > 5) lines.push(`        … and ${items.length - 5} more`);
  lines.push(
    `    Whether ${pkg.version} is on npm is not checked here — this guard makes no network`,
    '    call — so it may be published already or not at all. Either way the declared',
    '    version no longer describes the shipped code.',
  );
  return lines.join('\n');
}

const majorOf = (version) => Number.parseInt(String(version).split('.')[0], 10);

/** The problem text for one package, or null: a MAJOR version that rose without a breaking commit. */
export function bumpMagnitudeProblem({ name, from, to, breaking }) {
  if (!(majorOf(to) > majorOf(from)) || breaking) return null;
  return `${name}: ${from} -> ${to} raises the major version, but no commit since the last release is marked breaking`;
}

/** The newest release tag that is an ancestor of HEAD and not HEAD itself, or null. */
function lastReleaseTag(root) {
  try {
    const head = gitIn(root, 'rev-parse', 'HEAD').trim();
    for (const tag of gitIn(
      root,
      'tag',
      '--list',
      'v[0-9]*',
      '--merged',
      'HEAD',
      '--sort=-v:refname',
    )
      .split('\n')
      .filter(Boolean)) {
      if (gitIn(root, 'rev-parse', `${tag}^{commit}`).trim() !== head) return tag;
    }
  } catch {
    /* not a git checkout */
  }
  return null;
}

/** Is a commit since `tag` that touches `dir` marked as breaking? */
function breakingSince(root, tag, dir) {
  const log = gitIn(root, 'log', '--format=%s%n%b%x00', `${tag}..HEAD`, '--', dir);
  return log
    .split('\0')
    .some(
      (c) =>
        /^[a-z]+(\([^)]*\))?!:/m.test(c.split('\n')[0] ?? '') || /^BREAKING[ -]CHANGE:/m.test(c),
    );
}

/** Sub-packages whose major version rose since the last release tag without a breaking commit. */
export function majorBumpsSinceLastRelease(root = repoRoot) {
  const baseTag = lastReleaseTag(root);
  if (!baseTag) return { baseTag: null, problems: [] };
  const problems = [];
  for (const pkg of publishablePackages(root)) {
    let from;
    try {
      from = JSON.parse(gitIn(root, 'show', `${baseTag}:${pkg.dir}/package.json`)).version;
    } catch {
      continue; // not in the last release: a new package
    }
    const problem = bumpMagnitudeProblem({
      name: pkg.name,
      from,
      to: pkg.version,
      breaking: breakingSince(root, baseTag, pkg.dir),
    });
    if (problem) problems.push(problem);
  }
  return { baseTag, problems };
}

function main() {
  if (process.env.MONOMIND_ALLOW_STALE_PACKAGES === '1') {
    console.log('✓ package bump check skipped (MONOMIND_ALLOW_STALE_PACKAGES=1)');
    process.exit(0);
  }

  const stale = stalePackages();
  if (stale.length) {
    console.error('\n✗ publish blocked: shipped code changed without a version bump\n');
    for (const entry of stale) {
      console.error(formatStaleEntry(entry));
      console.error('');
    }
    console.error(
      '  Every sibling is pinned as workspace:*, which pnpm resolves at pack time to the\n' +
        '  version the package declares. Leaving it unchanged publishes a CLI that depends on\n' +
        '  whatever that version resolves to on npm — the older tarball published under it, or\n' +
        '  nothing at all — so the change reaches nobody and nothing looks wrong.\n\n' +
        '  Fix: bump the version of each package listed above, then publish it before the CLI.\n' +
        '  If a change genuinely ships nothing, set MONOMIND_ALLOW_STALE_PACKAGES=1.\n',
    );
    process.exit(1);
  }

  if (process.env.MONOMIND_ALLOW_MAJOR_BUMP !== '1') {
    const { baseTag, problems } = majorBumpsSinceLastRelease();
    if (problems.length) {
      console.error(`\n✗ publish blocked: a sub-package jumped a major version since ${baseTag}\n`);
      for (const p of problems) console.error(`    ${p}`);
      console.error(
        '\n  Each sub-package keeps its OWN semver line: only monomind and @monoes/monomindcli take the\n' +
          '  release number. Bump a sub-package by its own change (patch/minor), and use a major only with a\n' +
          '  breaking commit (`type(scope)!:` or a `BREAKING CHANGE:` footer). A published version cannot be\n' +
          '  taken back (#636). If a major is intended, set MONOMIND_ALLOW_MAJOR_BUMP=1.\n',
      );
      process.exit(1);
    }
  }

  console.log(
    '✓ package bump check ok — every publishable package is newer than its shipped changes',
  );
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) main();
