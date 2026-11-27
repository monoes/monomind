#!/usr/bin/env node
/**
 * Release guard: every package of the release that is on npm must carry
 * `dist.attestations` (npm provenance).
 *
 *   node scripts/check-release-attestations.mjs [--base <ref>]
 *
 * Why (#797): 2.29.3 and 2.29.4 were published from a machine minutes before
 * the tag-triggered workflow ran, so the workflow skipped them and neither has
 * provenance. Only .github/workflows/release.yml (id-token: write,
 * NPM_CONFIG_PROVENANCE) produces attestations, so a missing one means the
 * version was published by hand. Packages not on npm yet are skipped, so this
 * can run before the publish; the workflow runs it again after.
 *
 * The `name@version` entries of MONOMIND_JUST_PUBLISHED, which the workflow
 * sets to what its run published, are not skipped: each is waited for
 * (scripts/npm-propagation.mjs, ~26 minutes) and then checked, and the check
 * fails if npm still does not serve one (#797).
 *
 * Skipped when no release tag is reachable and nothing was just published.
 * MONOMIND_ALLOW_NO_ATTESTATIONS=1 skips it.
 */
import { execFileSync } from 'node:child_process';
import {
  JUST_PUBLISHED_BACKOFF,
  minutes,
  parseJustPublished,
  sleepSeconds,
  waitForVersions,
} from './npm-propagation.mjs';
import { changedPackages, previousTag } from './release-packages.mjs';

/**
 * Pure check. `releaseSet` is a list of {name, version}; `getDist(name,
 * version)` (injectable) returns the registry `dist` object, or null when the
 * version is not on npm. Returns the published packages lacking attestations.
 */
export function findMissingAttestations({ releaseSet, getDist }) {
  const problems = [];
  for (const { name, version } of releaseSet) {
    const dist = getDist(name, version);
    if (dist && !dist.attestations) problems.push({ name, version });
  }
  return problems;
}

/** The registry `dist` of name@version, null on 404; throws if unreachable. */
function npmDist(name, version) {
  try {
    const out = execFileSync('npm', ['view', `${name}@${version}`, 'dist', '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.trim() ? JSON.parse(out) : {};
  } catch (err) {
    const text = `${err.stdout ?? ''}${err.stderr ?? ''}`;
    if (text.includes('E404') || text.includes('404')) return null;
    throw new Error(`could not reach the npm registry for ${name}@${version}`);
  }
}

/** `name@version` as {name, version}; a scoped name starts with its own `@`. */
function toPin(spec) {
  const at = spec.lastIndexOf('@');
  return { name: spec.slice(0, at), version: spec.slice(at + 1) };
}

/**
 * Waits for what this run published, then checks it along with the rest of the
 * release set. `justPublished` is a Set of `name@version`. Returns `problems`
 * (served without attestations), `checked` (how many versions were looked at)
 * and `missing` / `unreachable`: just published and still unanswered at the
 * bound, in which case nothing is checked.
 */
export function checkAttestations({ releaseSet, justPublished, getDist, sleep, log }) {
  const published = [...justPublished].map(toPin);
  const dists = new Map();
  const { missing, unreachable } = waitForVersions({
    pins: published,
    justPublished,
    // The wait asks for `dist` itself, so what is waited for is what gets checked.
    fetchVersions: (name) => {
      const { version } = published.find((p) => p.name === name);
      try {
        const dist = getDist(name, version);
        if (!dist) return null;
        dists.set(`${name}@${version}`, dist);
        return new Set([version]);
      } catch {
        return false;
      }
    },
    sleep,
    log,
  });
  if (missing.length || unreachable.length)
    return { problems: [], missing, unreachable, checked: 0 };
  const others = releaseSet.filter((p) => !justPublished.has(`${p.name}@${p.version}`));
  const all = [...published, ...others];
  const problems = findMissingAttestations({
    releaseSet: all,
    getDist: (name, version) => dists.get(`${name}@${version}`) ?? getDist(name, version),
  });
  return { problems, missing, unreachable, checked: all.length };
}

function reportUnanswered({ missing, unreachable }, error) {
  const why = missing.length
    ? `still not served by npm after about ${minutes(JUST_PUBLISHED_BACKOFF)} minutes`
    : 'could not reach the npm registry';
  error(`\n✗ attestation check: ${why}, so the provenance of this run's publish is unchecked\n`);
  for (const p of [...missing, ...unreachable]) error(`    ${p.name}@${p.version}`);
  error(
    '\n  npm already accepted the publish: do not publish by hand. Once' +
      '\n  `npm view <name>@<version> dist` answers, re-run the failed job.\n',
  );
}

/** Returns the exit code. */
export function main({
  argv = process.argv,
  env = process.env,
  getDist = npmDist,
  sleep = sleepSeconds,
  log = console.log,
  error = console.error,
} = {}) {
  if (env.MONOMIND_ALLOW_NO_ATTESTATIONS === '1') {
    log('✓ attestation check skipped (MONOMIND_ALLOW_NO_ATTESTATIONS=1)');
    return 0;
  }
  const justPublished = parseJustPublished(env.MONOMIND_JUST_PUBLISHED);
  const i = argv.indexOf('--base');
  const base = i > -1 ? argv[i + 1] : previousTag();
  if (!base && justPublished.size === 0) {
    log('✓ attestation check skipped — no previous v* release tag is reachable');
    return 0;
  }
  const releaseSet = base ? changedPackages(base) : [];
  const result = checkAttestations({ releaseSet, justPublished, getDist, sleep, log });
  if (result.missing.length || result.unreachable.length) {
    reportUnanswered(result, error);
    return 1;
  }
  if (result.problems.length) {
    error('\n✗ published without npm provenance (no dist.attestations)\n');
    for (const p of result.problems) error(`    ${p.name}@${p.version}`);
    error(
      '\n  Only the tag-triggered release workflow publishes with provenance; never run' +
        '\n  `npm publish` or `pnpm publish` by hand (#797). See doc/publishing.md.\n',
    );
    return 1;
  }
  log(`✓ attestation check ok — ${result.checked} package(s) in the release set`);
  return 0;
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`✗ attestation check: ${err.message}`);
    process.exit(1);
  }
}
