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
const { writtenContent } = require(path.join(HELPERS, 'handlers', 'bash-command-scan.cjs'));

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
  'grouped redirect': `{ echo "A=1"; echo "${PWD_LINE}"; } > .env`,
  'loop redirect': `for f in a; do echo ${AWS}; done > keys.txt`,
  'after another command': `mkdir -p cfg && cd cfg && echo ${AWS} > key`,
  'inside if': `if true; then echo ${AWS} >> key; fi`,
  'nested shell': `bash -c 'echo ${AWS} > /tmp/k'`,
  'shell heredoc': `sh <<'EOF'\necho ${AWS} > key\nEOF`,
  'quoted target': `echo ${AWS} > "$HOME/key file"`,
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
