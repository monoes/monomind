/**
 * The secrets gate on the Bash path: content a command writes to a file
 * (heredoc, redirect, tee, echo/printf) is checked like Write content, while
 * reading, searching or merely passing a secret on is left alone.
 *
 * The fake credentials and credential-shaped names are assembled from
 * fragments: literal ones here would be blocked by the gate under test.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const HELPERS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.claude/helpers');
const HOOK = path.join(HELPERS, 'hook-handler.cjs');
const gates = require(path.join(HELPERS, 'handlers', 'gates-handler.cjs'));
const { writtenContent } = require(path.join(HELPERS, 'handlers', 'bash-write-scan.cjs'));

const AWS = 'AKIA' + 'Q7WJ3LXN9PRT4VYZ';
const ANT = 'sk-' + 'ant-' + 'abcdefghijklmnopqrstuvwxyz123456';
const PASS = 'Zr8#kQ2m' + 'Lp9vXw4tN7hB6';
const PEM = '-----BEGIN ' + 'PRIVATE KEY-----';
const PW = 'PASS' + 'WORD';
const TOK = 'TOK' + 'EN';
const pw = PW.toLowerCase();
const tok = TOK.toLowerCase();
const apiKey = 'api' + 'Key';
const PWD_LINE = `DB_${PW}=${PASS}`;
const GH = 'ghp_' + 'a1B2c3D4e5F6'.repeat(3);
const SK = 's' + 'k-';
/** A shell or template variable reference, spelled without interpolating. */
const ref = (name) => `$\{${name}}`;

const blocks = (command) => {
  const written = writtenContent(command).join('\n');
  return written !== '' && gates.checkSecrets(written).triggered;
};

const WRITES = {
  'heredoc to a file': `cat > .env <<EOF\nAWS_ACCESS_KEY_ID=${AWS}\nEOF`,
  'heredoc, redirect after the marker': `cat <<'EOF' >> config/settings.ini\n${PWD_LINE}\nEOF`,
  'heredoc with tabs stripped': `cat <<-END > id_rsa\n\t${PEM}\n\tEND`,
  'heredoc to tee': `sudo tee /etc/app.env > /dev/null <<EOF\n${PWD_LINE}\nEOF`,
  'heredoc piped to tee': `cat <<EOF | tee -a .env\nKEY=${ANT}\nEOF`,
  'heredoc after arithmetic': `n=$((1 + 2)) && cat > a.env <<EOF\n${PWD_LINE}\nEOF`,
  'heredoc whose body has ((': `cat > a.js <<'EOF'\nrun((x) => x);\nconst k = "${ANT}";\nEOF`,
  'echo redirect': `echo "${PWD_LINE}" > .env`,
  'echo append, unquoted': `echo AWS_ACCESS_KEY_ID=${AWS}>>.env`,
  'echo of a quoted assignment': `echo 'export const ${pw} = "${PASS}";' > src/db.ts`,
  'printf redirect': `printf '${tok}=%s\\n' "${ANT}" > ~/.netrc`,
  'printf double-quoted lines': `printf "a=1\\n${PWD_LINE}\\n" > .env`,
  'echo piped to tee': `echo "${ANT}" | tee key.txt`,
  'echo through a filter': `echo ${AWS} | tr -d '\\n' > key`,
  'here-string': `cat <<< "${PWD_LINE}" > .env`,
  'stdout and stderr, csh form': `echo "${PWD_LINE}" >& .env`,
  'stdout and stderr, appended': `echo "${PWD_LINE}" &>> .env`,
  'heredoc read by a group': `{ cat; } > .env <<EOF\n${PWD_LINE}\nEOF`,
  'subshell in a case': `case x in x) (echo "${PWD_LINE}" > .env) ;; esac`,
  'case with a parenthesised pattern': `case x in (x) echo "${PWD_LINE}" > .env ;; esac`,
  'variable in front of sh -c': `KEY="${ANT}" sh -c 'echo "$KEY" > .env'`,
  'jq assignment': `jq '.${apiKey} = "${ANT}"' config.json > config.new.json`,
  'two wrappers': `echo "${ANT}" | sudo env FOO=1 tee .env`,
  'grouped redirect': `{ echo "A=1"; echo "${PWD_LINE}"; } > .env`,
  'loop redirect': `for f in a; do echo ${AWS}; done > keys.txt`,
  'after another command': `mkdir -p cfg && cd cfg && echo ${AWS} > key`,
  'inside if': `if true; then echo ${AWS} >> key; fi`,
  'nested shell': `bash -c 'echo ${AWS} > /tmp/k'`,
  'shell heredoc': `sh <<'EOF'\necho ${AWS} > key\nEOF`,
  'quoted target': `echo ${AWS} > "$HOME/key file"`,
  'redirect first': `> .env echo "AWS_ACCESS_KEY_ID=${AWS}"`,
  'redirect first, to a heredoc': `>.env cat <<EOF\n${PWD_LINE}\nEOF`,
  'printf with a separate value': `printf 'DB_${PW}=%s\\n' '${PASS}' > .env`,
  'printf reusing its format': `printf '%s=%s\\n' A 1 DB_${PW} '${PASS}' > .env`,
  'printf into a variable': `printf -v line 'DB_${PW}=%s' '${PASS}'; echo "$line" > .env`,
  'jq -n': `jq -n '{"${apiKey}":"${ANT}"}' > config.json`,
  'jq --arg': `jq --arg k '${ANT}' '.key = $k' in.json > out.json`,
  'through grep': `cat <<EOF | grep -v '^#' > .env\n${PWD_LINE}\nEOF`,
  'through cut and an unknown filter': `echo '${PWD_LINE}' | cut -c1- | dos2unix > .env`,
  subshell: `(echo "${AWS}"; echo "ok") > .env`,
  'subshell, piped on': `(echo ${AWS}; echo ok) | tee .env`,
  'brace group, piped on': `{ echo ${AWS}; } | tee .env`,
  'pipe into a group': `echo ${AWS} | (cat > .env)`,
  'exec redirect': `exec > .env; echo ${AWS}`,
  'case arm': `case $1 in a) echo ${AWS};; esac > .env`,
  variable: `KEY="${ANT}"; echo "$KEY" > .env`,
  'variable in an assignment': `P='${PASS}' && echo "DB_${PW}=${ref('P')}" > .env`,
  'exported variable in a heredoc': `export P='${PASS}'\ncat > .env <<EOF\nDB_${PW}=$P\nEOF`,
  'loop variable': `for k in ${AWS}; do echo "$k" >> keys; done`,
  'dd of=': `dd of=.env <<EOF\n${PWD_LINE}\nEOF`,
  'bash -ce': `bash -ce 'echo ${AWS} > key'`,
  'sh -c --': `sh -c -- 'echo ${AWS} > key'`,
  'a shell script writing to stdout': `bash -c 'echo ${AWS}' > key`,
  eval: `eval 'echo ${AWS} > key'`,
  'script piped to a shell': `echo 'echo ${AWS} > key' | sh`,
  'clobber redirect': `echo ${AWS} >| key`,
  'sudo with a user': `echo ${AWS} | sudo -u app tee /srv/key`,
};

const ORDINARY = {
  'grep for a key': `grep -rn "${AWS}" . > matches.txt`,
  'grep for a key, errors discarded': `grep -rn ${AWS} src 2>/dev/null`,
  'echo to the terminal': `echo "${PWD_LINE}"`,
  'echo to stderr': `echo "${PWD_LINE}" >&2`,
  'echo discarded': `echo "${ANT}" > /dev/null 2>&1`,
  'key passed as a header': `curl -H "Authorization: Bearer ${ANT}" https://api.example.com > out.json`,
  'key in the environment': `API_KEY=${ANT} node run.js > run.log 2>&1`,
  'key piped to a login': `echo ${AWS} | docker login --password-stdin registry > login.log`,
  'heredoc fed to an interpreter': `python3 - > out.txt <<'EOF'\nprint("${AWS}")\nEOF`,
  'reading a secret file': `cat .env | grep ${PW} > vars.txt`,
  'copying a secret file': 'cat ~/.aws/credentials | tee /tmp/copy > /dev/null',
  'a variable, not a value': `echo "GITHUB_${TOK}=$GITHUB_${TOK}" >> "$GITHUB_ENV"`,
  'a long variable reference': `echo "NPM_${TOK}=${ref(`NPM_${TOK}_FOR_PUBLISH_V2`)}" > .npmrc.ci`,
  'a command substitution': `echo "${pw}=$(openssl rand -base64 32)" >> .env`,
  'code reading the environment': `cat > src/client.ts <<'EOF'\nconst ${apiKey} = process.env.OPENAI_API_KEY;\nconst ${tok} = process.env.API_${TOK}_V2!;\nEOF`,
  'compose file with references': `cat > compose.yml <<'EOF'\nPOSTGRES_${PW}: ${ref(`POSTGRES_${PW}_PROD_2`)}\n${tok}: $${ref(` secrets.GITHUB_${TOK} `)}\nEOF`,
  'a placeholder': `echo "${apiKey}=your-example-key-goes-Here-1" > .env.example`,
  'test fixture': `cat > fixture.env <<EOF\n${pw}=Test-fixture-Passw0rd-123\nEOF`,
  'a commit message': `git commit -m "document the ${pw}: field" 2>&1 | tail -3`,
  'build log': 'pnpm run build > build.log 2>&1',
  'search results to a file': `rg -n "${apiKey}" src/ | sort | uniq > /tmp/hits.txt`,
  'sed to a new file': `sed 's/${tok}: .*/${tok}: REDACTED/' config.yml > config.clean.yml`,
  'jq on a file': `jq '.${pw}' config.json > /tmp/out`,
  'arrow in a quoted string': 'echo "a -> b => c" && ls',
  'stderr to a file': `gh api /user -H "${tok}: ${ANT}" 2> err.log`,
  'a heredoc of documentation':
    "cat > README.md <<'EOF'\n# Title\nSet `API_KEY` in your environment.\nEOF",
  'a task name': `echo "ta${SK}2026-12-26-refactor-auth-module" > todo.md`,
  'a disk report': `echo "di${SK}usage-report-2026-01-summary" > name.txt`,
  'a token endpoint': `echo "${tok}: https://oauth2.googleapis.com/${tok}" > config.yml`,
  'a working directory': `echo "${pw.replace('assword', 'wd')}=/srv/Alice/Projects/app-v2" > env.log`,
  'a Windows path': `echo '${tok}=C:\\Users\\Alice\\AppData\\Local-v2' > env.log`,
  'a default value': `cat > run.sh <<'EOF'\nDB_${PW}=${ref(`DB_${PW}:-localdev123`)}\nEOF`,
  'a group that does not write the key': `echo "${AWS}" && if true; then echo "ok"; fi > status.log`,
  'a loop that does not write the key': `echo ${AWS}; for f in a; do echo ok; done > status.log`,
  'a subshell that does not write the key': `echo ${AWS}; (echo ok) > status.log`,
  'a variable never written': `K=${AWS}; echo ok > status.log`,
  'a substitution beside the redirect': `echo ok $(date) > status.log; echo ${AWS}`,
  'a comment': `echo ok > status.log # rotate ${AWS}`,
  'a key swallowed mid-pipe': `echo ${AWS} | sha256sum | cut -c1-8 > key.sum`,
};

describe('content written through Bash', () => {
  it.each(Object.entries(WRITES))('is checked: %s', (_name, command) => {
    expect(blocks(command)).toBe(true);
  });

  it.each(Object.entries(ORDINARY))('leaves alone: %s', (_name, command) => {
    expect(blocks(command)).toBe(false);
  });

  it('the Write rules allow an environment reference too, and nothing more', () => {
    expect(gates.checkSecrets(`const ${apiKey} = process.env.OPENAI_API_KEY;`).triggered).toBe(
      false,
    );
    expect(gates.checkSecrets(PWD_LINE).triggered).toBe(true);
    expect(gates.checkSecrets(`${pw}=$uperSecretPassw0rd-99`).triggered).toBe(true);
  });

  it.each([
    ['in a URL', `${tok}=https://example.com/cb?k=${ANT}`],
    ['as a default value', `KEY=${ref(`KEY:-${ANT}`)}`],
    ['in a path', `/srv/keys/${GH}`],
    ['after a path separator', `dir/${ANT}`],
    ['on its own', AWS],
  ])('a known key format stays blocked %s', (_name, text) => {
    expect(gates.checkSecrets(text).triggered).toBe(true);
    expect(blocks(`echo '${text}' > out`)).toBe(true);
  });

  it.each([
    ['heredoc markers', `echo ${'<<a '.repeat(80_000)}> out.txt`],
    ['heredocs', `${'cat <<a >>f\nx\na\n'.repeat(20_000)}`],
    ['arithmetic', `echo ${'$((1<<2)) '.repeat(30_000)}> f`],
    ['quoted pieces in one word', `echo ${"a''".repeat(100_000)} > f`],
    ['groups', `${'( '.repeat(40_000)}${'echo a; '.repeat(12_000)}${') '.repeat(40_000)}> f`],
    ['pipes to tee', `echo ${'x'.repeat(50_000)}${' | tee a'.repeat(30_000)}`],
    ['open variables', `echo ${'${a:-'.repeat(60_000)} > f`],
    ['redirects', `echo a ${'>b '.repeat(100_000)}`],
    ['printf padding', `printf "%${'0'.repeat(300_000)}" > f`],
    ['jq flags', `jq -${'n'.repeat(300_000)}1 > f`],
    ['shell flags', `sh -${'c'.repeat(300_000)}1 > f`],
    ['backslashes', `echo "${'\\d\\n'.repeat(80_000)}" > f`],
    ['scripts with variables', `${'A=b sh -c "echo $A" > f; '.repeat(12_000)}`],
    ['repeated variables', `a=${'x'.repeat(100_000)}; echo ${'$a '.repeat(60_000)}> f`],
  ])('300 KB of %s is read in linear time', (_name, command) => {
    expect(command.length).toBeGreaterThanOrEqual(250_000);
    // The best of three: a busy machine slows one run, a quadratic scan all of them.
    const times = [1, 2, 3].map(() => {
      const start = performance.now();
      writtenContent(command);
      return performance.now() - start;
    });
    expect(Math.min(...times)).toBeLessThan(500);
  });

  it('blocks through the pre-bash hook, without echoing the value', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bash-secret-'));
    const run = (command) =>
      spawnSync(process.execPath, [HOOK, 'pre-bash'], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
        encoding: 'utf-8',
        cwd: tmp,
        env: { ...process.env, CLAUDE_PROJECT_DIR: tmp, MONOMIND_MONOFENCE_GATE: 'off' },
      });
    const blocked = run(WRITES['heredoc to a file']);
    expect(blocked.status).toBe(2);
    expect(blocked.stderr).toContain('secret');
    expect(blocked.stderr).not.toContain(AWS);
    expect(run(ORDINARY['grep for a key']).status).toBe(0);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('adds little time per command', () => {
    const big = `cat > big.txt <<EOF\n${'a line of ordinary text = 1\n'.repeat(4000)}EOF`;
    const commands = [...Object.values(WRITES), ...Object.values(ORDINARY)];
    blocks(big);
    const start = performance.now();
    for (let i = 0; i < 20; i++) for (const c of commands) blocks(c);
    expect((performance.now() - start) / (20 * commands.length)).toBeLessThan(5);
    const bigStart = performance.now();
    blocks(big);
    expect(performance.now() - bigStart).toBeLessThan(100);
  });
});
