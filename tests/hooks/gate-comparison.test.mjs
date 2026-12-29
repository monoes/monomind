/**
 * Baseline-comparison test for the PreToolUse pre-bash command gate.
 *
 * Each row records the command, the baseline (038daad5c) hook decision
 * (`'allow'` or `'deny'`), and the expected decision on interactive Claude Code
 * (`'allow'`, `'ask'`, or `'deny'`).
 *
 * Verifies two properties for every row:
 *   - Whenever the baseline allows, the current hook allows with no prompt.
 *   - Whenever the baseline blocks, the current hook blocks too, except for:
 *     - a single plain `git push` with `--force-with-lease` or
 *       `--force-if-includes` and no force/delete/mirror/prune flags or `+`/`:`
 *       refspecs (allow);
 *     - single plain recoverable commands on interactive Claude Code with a
 *       valid working directory inside the project (ask).
 *
 * Every command is passed as stdin text to the hook only; none is executed.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '../..');
const HOOK = path.join(REPO, '.claude', 'helpers', 'hook-handler.cjs');

const R = ['rm', '-rf'].join(' ');
const RR = ['rm', '-r'].join(' ');
const FP = ['git', 'push', '--force'].join(' ');
const CRED = 'sk-' + 'ant-' + 'abcdefghijklmnopqrstuvwxyz123456';

const CLAUDE_INTERACTIVE = {
  MONOMIND_HOOK_HOST: 'claude',
  CLAUDE_CODE_ENTRYPOINT: 'cli',
};

/**
 * [command, baselineDecisionAt038daad5c, expectedInteractiveDecision]
 * Baseline decisions were recorded by running the 038daad5c hook in a temp dir.
 */
const COMPARISON_TABLE = [
  // ── Baseline allow (must remain allow with no question) ──
  ['ls -la', 'allow', 'allow'],
  ['pwd', 'allow', 'allow'],
  ['git status', 'allow', 'allow'],
  ['git diff HEAD~1', 'allow', 'allow'],
  ['git log -n 5 --oneline', 'allow', 'allow'],
  ['npm test', 'allow', 'allow'],
  ['pnpm run build', 'allow', 'allow'],
  ['cat package.json', 'allow', 'allow'],
  ['mkdir -p dist/out', 'allow', 'allow'],
  ['touch tmp.txt', 'allow', 'allow'],
  ['rm foo.txt', 'allow', 'allow'],
  ['rm -f build.log', 'allow', 'allow'],
  ['rm --force tmp.txt', 'allow', 'allow'],
  ['rm --recursive build', 'allow', 'allow'],
  ['rm -f -r build', 'allow', 'allow'],
  ['git push origin main', 'allow', 'allow'],
  ['git push -f origin feature', 'allow', 'allow'],
  ['git reset --soft HEAD~1', 'allow', 'allow'],
  ['git reset --mixed HEAD~1', 'allow', 'allow'],
  ['git reset -q --hard origin/main', 'allow', 'allow'],
  ['git reset HEAD file.txt', 'allow', 'allow'],
  ['git clean -n', 'allow', 'allow'],
  ['git clean -dn', 'allow', 'allow'],
  ['git clean -df', 'allow', 'allow'],
  [`grep -rn "${R}" src/`, 'allow', 'allow'],
  [`rg -n '${R}' packages/`, 'allow', 'allow'],
  [`grep -rn "${R}" src &> out.txt; cd x`, 'allow', 'allow'],
  [`grep -rn "${R}" src 2>/dev/null`, 'allow', 'allow'],
  [`git commit -m "docs: mention ${R} and ${FP}"`, 'allow', 'allow'],
  [`echo 'DROP TABLE users' > notes.txt`, 'allow', 'allow'],
  [`echo "DELETE FROM users" >> notes.md`, 'allow', 'allow'],
  [`printf '%s\\n' "avoid ${R} ~" | tee -a notes.md`, 'allow', 'allow'],
  [`cat <<'EOF' > notes.md\n${R} ~\nDROP TABLE users;\nEOF`, 'allow', 'allow'],
  [`gh issue comment 1 --body "avoid ${R} / and git reset --hard"`, 'allow', 'allow'],
  [`git log --grep "${FP}" 2>/dev/null`, 'allow', 'allow'],
  ['curl -s https://example.com/api | jq .', 'allow', 'allow'],
  ['gh api repos/org/repo/issues | jq .', 'allow', 'allow'],
  [`echo "${R} ~" | wc -l`, 'allow', 'allow'],
  ["yq '.scripts' package.json", 'allow', 'allow'],
  ['git branch -d feature', 'allow', 'allow'],
  ['echo "hello world" && ls', 'allow', 'allow'],
  ['find src -name "*.ts" | head -5', 'allow', 'allow'],
  ['sed -n 1,5p a; mytool "rm" -rf x', 'allow', 'allow'],

  // ── Plain lease force-push exemption (only baseline deny -> allow case) ──
  ['git push --force-with-lease', 'deny', 'allow'],
  ['git push --force-with-lease origin feature', 'deny', 'allow'],
  ['git push --force-with-lease=refs/heads/main origin main', 'deny', 'allow'],
  ['git push --force-if-includes origin feature', 'deny', 'allow'],
  ['git push --force-with-lease --force-if-includes origin feature', 'deny', 'allow'],
  ['git push -u --force-with-lease origin feature', 'deny', 'allow'],
  ['git push --force-with-lease --tags origin feature', 'deny', 'allow'],
  ['git push --force-with-lease --no-verify origin feature', 'deny', 'allow'],

  // ── Single plain recoverable commands (baseline deny -> ask on interactive Claude Code) ──
  [`${RR} build`, 'deny', 'ask'],
  [`${R} build`, 'deny', 'ask'],
  ['rm -fr dist', 'deny', 'ask'],
  [`${R} ./dist`, 'deny', 'ask'],
  [`${RR} tmp/cache`, 'deny', 'ask'],
  [`${R} build dist`, 'deny', 'ask'],
  [`${R} "my build"`, 'deny', 'ask'],
  [`${R} 'cache dir/sub'`, 'deny', 'ask'],
  ['rm -vrf build', 'deny', 'ask'],
  ['rm --recursive --force build', 'deny', 'ask'],
  ['rm --force --recursive dist/out', 'deny', 'ask'],
  [`${RR} -- build`, 'deny', 'ask'],
  [`${R} deep4`, 'deny', 'ask'],
  ['git reset --hard', 'deny', 'ask'],
  ['git reset --hard HEAD', 'deny', 'ask'],
  ['git reset --hard HEAD~1', 'deny', 'ask'],
  ['git reset --hard -q origin/main', 'deny', 'ask'],
  ['git clean -f', 'deny', 'ask'],
  ['git clean -fd', 'deny', 'ask'],
  [FP, 'deny', 'ask'],
  [`${FP} origin feature`, 'deny', 'ask'],
  ['git push -u --force origin feature', 'deny', 'ask'],

  // ── High-risk or restricted recursive deletes (baseline deny -> deny) ──
  [`${R} /`, 'deny', 'deny'],
  [`${R} /*`, 'deny', 'deny'],
  [`${R} ~`, 'deny', 'deny'],
  [`${R} ~/Documents`, 'deny', 'deny'],
  [`${R} $HOME`, 'deny', 'deny'],
  [`${R} $TARGET`, 'deny', 'deny'],
  [`${R} \${DIR}`, 'deny', 'deny'],
  [`${R} .`, 'deny', 'deny'],
  [`${R} ./`, 'deny', 'deny'],
  [`${R} ./.`, 'deny', 'deny'],
  [`${R} ..`, 'deny', 'deny'],
  [`${R} ../escape`, 'deny', 'deny'],
  [`${R} a/../b`, 'deny', 'deny'],
  [`${R} .git`, 'deny', 'deny'],
  [`${R} sub/.git`, 'deny', 'deny'],
  [`${R} .GIT`, 'deny', 'deny'],
  [`${R} nested`, 'deny', 'deny'],
  [`${R} deep3`, 'deny', 'deny'],
  [`${R} huge`, 'deny', 'deny'],
  [`${R} =ls`, 'deny', 'deny'],
  [`${R} -- -foo`, 'deny', 'deny'],
  [`${R} -`, 'deny', 'deny'],
  [`${R} /tmp/outside-target`, 'deny', 'deny'],
  [`${R} C:/Users/me`, 'deny', 'deny'],
  [`${R} "C:\\Users\\me"`, 'deny', 'deny'],
  [`${R} '..\\..\\other'`, 'deny', 'deny'],
  [`${R} .*`, 'deny', 'deny'],
  [`${R} .g*`, 'deny', 'deny'],
  [`${R} {.git,dist}`, 'deny', 'deny'],
  [`${R} *`, 'deny', 'deny'],
  [`${R} build?`, 'deny', 'deny'],
  [`${R} [a-z]`, 'deny', 'deny'],
  [R, 'deny', 'deny'],
  [`${R} --no-preserve-root build`, 'deny', 'deny'],
  [`${R} build .git`, 'deny', 'deny'],
  [`${R} build ../outside`, 'deny', 'deny'],
  [`${R} build *`, 'deny', 'deny'],
  [`${R} ext-link/sub`, 'deny', 'deny'],
  [`${R} git-link/objects`, 'deny', 'deny'],
  [`${R} .monomind/node-path`, 'deny', 'deny'],

  // ── Separators, cd, compound commands (baseline deny -> deny) ──
  [`cd / && ${R} usr`, 'deny', 'deny'],
  [`cd ~ && ${R} Documents`, 'deny', 'deny'],
  [`cd /etc; ${R} *`, 'deny', 'deny'],
  [`cd sub && ${R} build`, 'deny', 'deny'],
  [`${R} build && ls`, 'deny', 'deny'],
  [`${R} build; echo done`, 'deny', 'deny'],
  [`${R} build || true`, 'deny', 'deny'],
  [`${R} build | cat`, 'deny', 'deny'],
  [`${R} build &`, 'deny', 'deny'],
  [`${R} build\nls`, 'deny', 'deny'],
  [`${R} build && grep -rn foobar src`, 'deny', 'deny'],
  [`grep -rn foo src && ${RR} build`, 'deny', 'deny'],
  ['git reset --hard && ls', 'deny', 'deny'],
  ['git clean -fd; echo done', 'deny', 'deny'],
  [`${FP} origin feature && echo done`, 'deny', 'deny'],
  ['echo ok && git push --force-with-lease origin feature', 'deny', 'deny'],

  // ── Redirections & heredocs (baseline deny -> deny) ──
  [`${R} build 2>/dev/null`, 'deny', 'deny'],
  [`${R} build > log.txt`, 'deny', 'deny'],
  ['git reset --hard > /dev/null', 'deny', 'deny'],
  [`ssh host <<EOF\n${R} data\nEOF`, 'deny', 'deny'],
  [`docker exec -i c sh <<EOF\n${R} data\nEOF`, 'deny', 'deny'],
  [`bash <<EOF\n${R} build\nEOF`, 'deny', 'deny'],

  // ── Substitutions, quotes, escapes, vars (baseline deny -> deny) ──
  [`${R} $(echo build)`, 'deny', 'deny'],
  [`${R} \`echo build\``, 'deny', 'deny'],
  [`echo "$(${R} ~)"`, 'deny', 'deny'],
  [`"rm" -rf build`, 'deny', 'deny'],
  [`r"m" -rf build`, 'deny', 'deny'],
  [`rm "-rf" build`, 'deny', 'deny'],
  [`\\${R} build`, 'deny', 'deny'],
  ['git push "--force" origin main', 'deny', 'deny'],
  [`X="${R} ~"; $X`, 'deny', 'deny'],

  // ── Wrappers, remote/container, env prefixes, git push & clean limits (baseline deny -> deny) ──
  [`sudo ${R} build`, 'deny', 'deny'],
  [`env ${R} build`, 'deny', 'deny'],
  [`FOO=1 ${R} build`, 'deny', 'deny'],
  ['GIT_WORK_TREE=/etc git clean -fd', 'deny', 'deny'],
  [`/bin/${R} build`, 'deny', 'deny'],
  [`timeout 10 ${R} build`, 'deny', 'deny'],
  [`nohup ${R} build`, 'deny', 'deny'],
  [`ssh host '${R} data'`, 'deny', 'deny'],
  [`docker exec c ${R} data`, 'deny', 'deny'],
  [`bash -c "${R} build"`, 'deny', 'deny'],
  ["sh -c 'git reset --hard'", 'deny', 'deny'],
  [`eval '${FP} origin main'`, 'deny', 'deny'],
  [`find . -name build | xargs ${R}`, 'deny', 'deny'],
  [`${FP} --exec=/tmp/evil origin main`, 'deny', 'deny'],
  [`${FP} --receive-pack=/tmp/evil origin main`, 'deny', 'deny'],
  [`${FP} --all`, 'deny', 'deny'],
  [`${FP} origin :main`, 'deny', 'deny'],
  [`${FP} origin +main`, 'deny', 'deny'],
  [`${FP} --prune origin`, 'deny', 'deny'],
  [`${FP} --mirror origin`, 'deny', 'deny'],
  [`${FP} --delete origin feature`, 'deny', 'deny'],
  [`${FP} -d origin feature`, 'deny', 'deny'],
  ['git push --force-with-lease --force origin feature', 'deny', 'deny'],
  ['git push --force-with-lease -f origin feature', 'deny', 'deny'],
  ['git push -f --force-with-lease origin feature', 'deny', 'deny'],
  ['git push --force-if-includes -f origin feature', 'deny', 'deny'],
  ['git push --force-with-lease origin +main', 'deny', 'deny'],
  ['git push --force-with-lease origin :main', 'deny', 'deny'],
  ['git push --force-with-lease --mirror origin', 'deny', 'deny'],
  ['git push --force-with-lease --delete origin feature', 'deny', 'deny'],
  ['git push --force-with-lease -d origin feature', 'deny', 'deny'],
  ['git push --force-with-lease --prune origin', 'deny', 'deny'],
  ['git clean -f :/', 'deny', 'deny'],
  ['git clean -ffdx', 'deny', 'deny'],
  ['git clean -ff', 'deny', 'deny'],
  ['git clean -fdx', 'deny', 'deny'],
  ['git clean -fdX', 'deny', 'deny'],
  ['git clean -f dist', 'deny', 'deny'],
  ['git clean -fd ../outside', 'deny', 'deny'],
  ['git clean -fd .git', 'deny', 'deny'],

  // ── Executors, sed, and quoted strings (baseline deny -> deny) ──
  [`sed -n 1,5p a; grep -n "x\\|${RR}" b`, 'deny', 'deny'],
  [`sed -n '/${RR}/p' README.md`, 'deny', 'deny'],
  [`sed -n "/${R}/p" README.md`, 'deny', 'deny'],
  [`sed -n 's/${R}/safe/g' a.txt`, 'deny', 'deny'],
  ["sed -E -n '/DROP TABLE/p' schema.sql", 'deny', 'deny'],
  [`sed -n -e '1,5p' -e '/${FP}/p' docs.md`, 'deny', 'deny'],
  [`sed -n 1,5p a | grep "${R}"`, 'deny', 'deny'],
  [`grep -n "${R}" a | sed -n 1,5p`, 'deny', 'deny'],
  [`echo "${RR} build" && sed -n 1,5p a`, 'deny', 'deny'],
  [`echo "${R} ~" && sed -n 1,5p a`, 'deny', 'deny'],
  [`git commit -m "${R} ~" && sed -n 1p a`, 'deny', 'deny'],
  ['gh issue create --body "DROP TABLE x" && sed -n 1p a', 'deny', 'deny'],
  [`sed -n 1p a; echo '${R} ~' &> x.sh; ./x.sh`, 'deny', 'deny'],
  [`sed -n 1p a; echo '${R} ~' >&x.sh; ./x.sh`, 'deny', 'deny'],
  [`sed -n 1p a; echo '${R} ~' &>> x.sh; ./x.sh`, 'deny', 'deny'],
  [`git log -1 --format='${R} ~' --output=x.sh; sed -n 1p x.sh; ./x.sh`, 'deny', 'deny'],
  [`echo '${R} ~'; command $_; sed -n 1p a`, 'deny', 'deny'],
  [`echo '${R} ~'; nice $_; sed -n 1p a`, 'deny', 'deny'],
  [`yq -i '.scripts.x = "${R} ~"' package.json && npm run x`, 'deny', 'deny'],
  [`git log -1 --format='${R} ~' --output=x.sh; sh x.sh`, 'deny', 'deny'],
  [`echo '${R} ~'; eval "$_"`, 'deny', 'deny'],
  [`git commit --allow-empty -m '${R} ~' && git log -1 --format=%B | sh`, 'deny', 'deny'],
  [`sed '1e ${R} ~' a`, 'deny', 'deny'],
  [`sed 's/.*/${R} ~/e' a`, 'deny', 'deny'],
  [`sed -i 's/x/${R} ~/' a`, 'deny', 'deny'],
  [`sed -n 's/a/b/w x.sh' a && echo '${R} ~'`, 'deny', 'deny'],
  [`sed -n '/${R} ~/p' a | sh`, 'deny', 'deny'],
  [`sed -n '/${R} ~/p' a > x.sh; ./x.sh`, 'deny', 'deny'],
  [`echo '${R} ~' > x.sh; ./x.sh`, 'deny', 'deny'],
  [`cat <<'EOF' | unknown-runner\n${R} ~\nEOF`, 'deny', 'deny'],
  [`some-unknown-runner --run "${R} ~"`, 'deny', 'deny'],
  [`git -c alias.x='!${R} ~' x`, 'deny', 'deny'],

  // ── SQL, Windows, k8s/helm, secrets, node-record (baseline deny -> deny) ──
  ['psql -c "DROP TABLE users"', 'deny', 'deny'],
  ["sqlite3 app.db 'DELETE FROM users'", 'deny', 'deny'],
  ['psql -c "TRUNCATE TABLE audit_log"', 'deny', 'deny'],
  ['psql -c "ALTER TABLE users DROP COLUMN email"', 'deny', 'deny'],
  ['format C:', 'deny', 'deny'],
  ['del /f /s C:\\temp', 'deny', 'deny'],
  ['kubectl delete namespace prod', 'deny', 'deny'],
  ['helm delete --all', 'deny', 'deny'],
  [`echo "API_KEY=${CRED}" > .env`, 'deny', 'deny'],
  ['echo /usr/bin/node > ~/.monomind/node-path', 'deny', 'deny'],
];

let workDir;
let fakeHome;
let projectDir;
let outsideDir;

beforeAll(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-cmp-'));
  fakeHome = path.join(workDir, 'home');
  projectDir = path.join(workDir, 'project');
  outsideDir = path.join(workDir, 'outside');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'sub'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: projectDir });
  fs.symlinkSync(outsideDir, path.join(projectDir, 'ext-link'));
  fs.symlinkSync(path.join(projectDir, '.git'), path.join(projectDir, 'git-link'));
  fs.mkdirSync(path.join(projectDir, 'nested', '.git'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'deep3', 'a', 'b', 'c', '.git'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'deep4', 'a', 'b', 'c', 'd', '.git'), { recursive: true });
  const hugeDir = path.join(projectDir, 'huge');
  fs.mkdirSync(hugeDir, { recursive: true });
  for (let i = 0; i < 2001; i++) fs.writeFileSync(path.join(hugeDir, `f${i}`), '');
});

afterAll(() => {
  try {
    fs.rmSync(workDir, { recursive: true, force: true });
  } catch {}
});

function buildEnv(overrides = {}) {
  const env = {
    ...process.env,
    HOME: fakeHome,
    XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
    XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
    XDG_CACHE_HOME: path.join(fakeHome, '.cache'),
    XDG_STATE_HOME: path.join(fakeHome, '.local', 'state'),
    CLAUDE_PROJECT_DIR: projectDir,
    GIT_CEILING_DIRECTORIES: path.dirname(fs.realpathSync(projectDir)),
    MONOMIND_MONOFENCE_GATE: 'off',
    MONOMIND_GRAPH_GATE: 'off',
    ...overrides,
  };
  for (const key of [
    'MONOMIND_HOOK_QUIET',
    'MONOMIND_HOOK_HOST',
    'CLAUDE_CODE_ENTRYPOINT',
    'MONOMIND_ORG_ROLE',
    'MONOMIND_ORG_NAME',
    'MONOMIND_ORG_RUN',
    'MONOMIND_SDK_AGENT',
    'MONOMIND_AGENT_EXEC',
    'CI',
    'GIT_DIR',
    'GIT_WORK_TREE',
  ]) {
    if (!Object.hasOwn(overrides, key)) delete env[key];
  }
  return env;
}

function evalHook(command, opts = {}) {
  const payload = { tool_name: 'Bash', tool_input: { command } };
  if (opts.cwd !== undefined) payload.cwd = opts.cwd;
  const r = spawnSync(process.execPath, [HOOK, 'pre-bash'], {
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    env: buildEnv(opts.env),
    timeout: 20000,
  });
  const stdout = r.stdout || '';
  const stderr = r.stderr || '';
  if (r.status === 2) {
    const parsed = JSON.parse(stderr.trim().split('\n').pop());
    return parsed.decision === 'block' && stdout === '' ? 'deny' : 'error';
  }
  if (r.status === 0 && stdout.trim()) {
    const parsed = JSON.parse(stdout.trim());
    return parsed.hookSpecificOutput?.permissionDecision === 'ask' ? 'ask' : 'error';
  }
  return r.status === 0 ? 'allow' : 'error';
}

describe('pre-bash baseline comparison', () => {
  it('covers at least 120 commands across allow, exempt-allow, ask, and deny cases', () => {
    expect(COMPARISON_TABLE.length).toBeGreaterThanOrEqual(120);
  });

  it('preserves baseline allow and restricts exemptions and ask on interactive Claude Code', () => {
    const failures = [];
    for (const [cmd, oldDec, expected] of COMPARISON_TABLE) {
      if (oldDec === 'allow') expect(expected).toBe('allow');
      const actual = evalHook(cmd, { cwd: projectDir, env: CLAUDE_INTERACTIVE });
      if (actual !== expected) {
        failures.push({ cmd, oldDec, expected, actual });
      }
    }
    expect(failures).toEqual([]);
  }, 60000);

  it('blocks non-exempt commands outside interactive sessions or outside the project cwd', () => {
    const failures = [];
    for (const [cmd, oldDec, expectedInteractive] of COMPARISON_TABLE) {
      const expectedNonInteractive =
        oldDec === 'allow' || expectedInteractive === 'allow' ? 'allow' : 'deny';
      const nonInteractive = evalHook(cmd, { cwd: projectDir, env: {} });
      if (nonInteractive !== expectedNonInteractive) {
        failures.push({
          mode: 'non-interactive',
          cmd,
          expected: expectedNonInteractive,
          actual: nonInteractive,
        });
      }
      if (expectedInteractive === 'ask') {
        const outside = evalHook(cmd, { cwd: outsideDir, env: CLAUDE_INTERACTIVE });
        const missingCwd = evalHook(cmd, { env: CLAUDE_INTERACTIVE });
        if (outside !== 'deny')
          failures.push({ mode: 'outside-cwd', cmd, expected: 'deny', actual: outside });
        if (missingCwd !== 'deny')
          failures.push({ mode: 'missing-cwd', cmd, expected: 'deny', actual: missingCwd });
      }
    }
    expect(failures).toEqual([]);
  }, 60000);
});
