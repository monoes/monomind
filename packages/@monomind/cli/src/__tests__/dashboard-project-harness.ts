/** Shared setup for the dashboard project-directory tests: temp directories,
 *  a real dashboard server on a loopback ephemeral port, and a git repository
 *  with custom settings whose programs only create marker files. */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const tmp = (prefix: string, base = process.env.TMPDIR || tmpdir()) =>
  mkdtempSync(join(base, prefix));

export async function startDashboard(projectDir: string) {
  const { startServer } = await import('../ui/server.mjs' as string);
  const { server, port } = await startServer({
    port: 0,
    projectDir,
    projectDirExplicit: true,
    openBrowser: false,
  });
  const header = () => ({
    'x-monomind-token': readFileSync(
      join(projectDir, '.monomind', 'dashboard-token'),
      'utf-8',
    ).trim(),
  });
  const send = (method: string, path: string, body?: unknown, extra: object = {}) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path,
          headers: {
            ...header(),
            ...(payload
              ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
              : {}),
            ...extra,
          },
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (c) => (text += c));
          res.on('end', () => resolve({ status: res.statusCode || 0, text }));
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
  const close = () => {
    server?.closeAllConnections?.();
    server?.close();
  };
  return { send, close, header, port: port as number };
}

/** A repository with one signed commit, one uncommitted change and custom
 *  settings for hooks, fsmonitor, filters and signatures. */
export function repoWithCustomSettings(dir: string) {
  const bin = join(dir, '..', `${dir.split('/').pop()}-programs`);
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(dir, '.monomind'), { recursive: true });
  const script = (name: string, body: string) => {
    const file = join(bin, `${name}.sh`);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const markers: string[] = [];
  const marking = (name: string) => {
    const marker = join(bin, `ran-${name}`);
    markers.push(marker);
    return script(name, `: > '${marker}'\ncat 2>/dev/null`);
  };
  const signer = script(
    'signer',
    "cat >/dev/null\necho '[GNUPG:] SIG_CREATED ' >&2\n" +
      "printf -- '-----BEGIN PGP SIGNATURE-----\\nx\\n-----END PGP SIGNATURE-----\\n'",
  );
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=dev@example.test', ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
  git('init', '-q');
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  writeFileSync(join(dir, 'b.dat'), 'one\n');
  git('add', 'a.txt', 'b.dat');
  git('-c', `gpg.program=${signer}`, 'commit', '-q', '-S', '-m', 'init');
  writeFileSync(join(dir, '.gitattributes'), '*.txt filter=one\n*.dat filter=two\n');
  writeFileSync(join(dir, 'a.txt'), 'two\n');
  writeFileSync(join(dir, 'b.dat'), 'two\n');
  writeFileSync(join(dir, '.monomind', 'monograph.db'), '');
  const hook = marking('hook');
  writeFileSync(join(dir, '.git', 'hooks', 'post-index-change'), `#!/bin/sh\n'${hook}'\n`);
  chmodSync(join(dir, '.git', 'hooks', 'post-index-change'), 0o755);
  for (const [key, value] of [
    ['core.fsmonitor', marking('fsmonitor')],
    ['filter.one.clean', marking('clean')],
    ['filter.one.process', marking('process')],
    ['log.showSignature', 'true'],
    ['gpg.program', marking('signature')],
  ])
    git('config', key, value);
  const twoClean = marking('clean-two');
  writeFileSync(
    join(dir, '.git', 'config'),
    `${readFileSync(join(dir, '.git', 'config'), 'utf8')}[filter "two"]\n\tclean = ${twoClean}\n`,
  );
  return {
    git,
    markers,
    ran: () => markers.filter((m) => existsSync(m)).map((m) => m.slice(bin.length + 1)),
  };
}
