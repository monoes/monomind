#!/usr/bin/env node
/**
 * Release guard: for a workspace package the CLI also installs on first use (monofence-ai), the
 * tarball integrity the CLI pins must be that of the tarball users get. `npm ci` refuses any other,
 * so a wrong pin breaks the first-use install.
 *
 *   node scripts/check-first-use-pins.mjs      # needs the build and the npm registry
 *
 *   - A version npm serves: the pin must equal its dist.integrity.
 *   - A version npm does not serve (released in the same run as the CLI): the pin must equal the
 *     sha512 of `pnpm pack` of the workspace package, the tarball `pnpm publish` uploads.
 *     release.yml runs this before it publishes anything.
 *   - An entry of MONOMIND_JUST_PUBLISHED: waited for (scripts/npm-propagation.mjs) and compared
 *     with npm's value, never with a pack. The CLI's prepublishOnly runs this, so the CLI is not
 *     published unless its pin matches what npm accepted.
 *
 * The packed bytes depend on the zlib of the Node that runs pnpm: compute a pin on Node 22, as the
 * release workflow does (doc/publishing.md, "A first-use pin released with the CLI"). The file
 * hashes beside the pin are checked by the CLI's optional-deps-pins.test.ts. No skip variable.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadWorkspace } from './check-release-deps.mjs';
import { parseJustPublished, sleepSeconds, waitForVersions } from './npm-propagation.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const LOCKS = 'packages/@monomind/cli/dist/src/utils/optional-deps-locks.js';

/** The tarball pins ({name, version, integrity}) in `locks` of packages `workspace` publishes. */
export function workspaceTarballPins(locks, workspace) {
  return Object.entries(locks)
    .filter(([name]) => workspace.has(name))
    .map(([name, lock]) => {
      const { version, integrity } = lock.packages[`node_modules/${name}`];
      return { name, version, integrity };
    });
}

function pnpmPack(dir, out) {
  execFileSync('pnpm', ['pack', '--pack-destination', out], { cwd: dir, stdio: 'pipe' });
}

/** The integrity of the tarball pnpm packs from `dir`. `pack` is injected by tests. */
export function packIntegrity(dir, pack = pnpmPack) {
  const out = mkdtempSync(join(tmpdir(), 'first-use-pack-'));
  try {
    pack(dir, out);
    const [tarball] = readdirSync(out);
    const digest = createHash('sha512')
      .update(readFileSync(join(out, tarball)))
      .digest('base64');
    return `sha512-${digest}`;
  } finally {
    for (const file of readdirSync(out)) unlinkSync(join(out, file));
    rmdirSync(out);
  }
}

/** npm's dist.integrity of name@version, null when it is not on npm; throws when npm cannot say. */
function npmIntegrity(name, version) {
  try {
    const out = execFileSync('npm', ['view', `${name}@${version}`, 'dist.integrity'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.trim() || null;
  } catch (err) {
    if (`${err.stdout ?? ''}${err.stderr ?? ''}`.includes('E404')) return null;
    throw new Error(`could not reach the npm registry for ${name}@${version}`);
  }
}

/**
 * One problem line per pin that does not hold. `fetchIntegrity` (like npmIntegrity) and
 * `packIntegrity` are injected; `justPublished` is a Set of `name@version`.
 */
export function checkFirstUsePins({
  pins,
  workspace,
  justPublished,
  fetchIntegrity,
  packIntegrity,
  sleep,
  log,
}) {
  const problems = [];
  for (const pin of pins) {
    const { name, version, integrity } = pin;
    const spec = `${name}@${version}`;
    const pkg = workspace.get(name);
    if (pkg.version !== version) {
      problems.push(`the CLI pins ${spec}, the workspace declares ${pkg.version}`);
      continue;
    }
    let served;
    if (justPublished.has(spec)) {
      const { missing, unreachable } = waitForVersions({
        pins: [pin],
        justPublished,
        fetchVersions: () => {
          try {
            served = fetchIntegrity(name, version);
            return served ? new Set([version]) : null;
          } catch {
            return false;
          }
        },
        sleep,
        log,
      });
      if (missing.length || unreachable.length) {
        const why = missing.length
          ? 'published by this run but still not served by npm'
          : 'could not reach the npm registry';
        problems.push(`${spec}: ${why}`);
        continue;
      }
    } else served = fetchIntegrity(name, version);
    const actual = served ?? packIntegrity(pkg.dir);
    const source = served ? 'npm serves' : 'pnpm pack';
    if (actual === integrity) log(`  ${spec}: the pin matches (${source})`);
    else
      problems.push(
        `${spec}: pinned ${integrity}, ${source} ${actual}` +
          (served ? '' : ` (Node ${process.version})`),
      );
  }
  return problems;
}

async function main() {
  const locks = join(repoRoot, LOCKS);
  if (!existsSync(locks)) throw new Error(`${LOCKS} is missing: run \`pnpm run build\` first`);
  const { OPTIONAL_DEPENDENCY_LOCKS } = await import(pathToFileURL(locks).href);
  const workspace = loadWorkspace();
  const pins = workspaceTarballPins(OPTIONAL_DEPENDENCY_LOCKS, workspace);
  const problems = checkFirstUsePins({
    pins,
    workspace,
    justPublished: parseJustPublished(process.env.MONOMIND_JUST_PUBLISHED),
    fetchIntegrity: npmIntegrity,
    packIntegrity,
    sleep: sleepSeconds,
    log: console.log,
  });
  if (problems.length) {
    console.error('\n✗ publish blocked: a first-use pin does not match the tarball users get\n');
    for (const p of problems) console.error(`    ${p}`);
    console.error(
      '\n  Fix: set that integrity (and the version, URL and file hashes) in' +
        '\n  packages/@monomind/cli/src/utils/optional-deps*.ts. See doc/publishing.md.\n',
    );
    process.exit(1);
  }
  console.log(`✓ first-use pin check ok — ${pins.map((p) => `${p.name}@${p.version}`).join(', ')}`);
}

// Real path, URL-encoded: comparing `file://${argv[1]}` fails for a symlink or a space, and a
// check that then does nothing exits 0.
const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    console.error(`✗ first-use pin check: ${err.message}`);
    process.exit(1);
  });
}
