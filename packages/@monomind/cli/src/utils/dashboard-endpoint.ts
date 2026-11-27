// Where the CLI's dashboard clients may send the token, and how they read it.
// The same rules as the hook helpers' .claude/helpers/utils/token-files.cjs
// (dashboard-token-senders.test.ts holds the two together).
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  type Stats,
} from 'node:fs';
import { basename } from 'node:path';

const TOKEN_NAME = /^dashboard-token(-\d+)?$/;
// One word, as the server writes it: nothing structured is taken for a token.
const TOKEN_VALUE = /^[A-Za-z0-9._~-]{1,256}$/;
const MAX_TOKEN_BYTES = 512;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const isOwnFile = (st: Stats): boolean => st.isFile() && st.nlink === 1;

/** The token in `file`, or '' unless it is a regular, singly linked file with a
 *  token file's name and content. */
export function readDashboardToken(file: string): string {
  let fd: number | undefined;
  try {
    if (!TOKEN_NAME.test(basename(file)) || !isOwnFile(lstatSync(file))) return '';
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const st = fstatSync(fd);
    if (!isOwnFile(st) || st.size > MAX_TOKEN_BYTES) return '';
    const value = readFileSync(fd, 'utf8').trim();
    return TOKEN_VALUE.test(value) ? value : '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The origin of `raw` when it is an http(s) address of this machine's loopback
 *  interface without credentials, else ''. The dashboard binds 127.0.0.1, and
 *  nothing meant for it goes anywhere else. */
export function loopbackOrigin(raw: unknown): string {
  try {
    const u = new URL(String(raw));
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return '';
    return LOOPBACK_HOSTS.has(u.hostname) ? u.origin : '';
  } catch {
    return '';
  }
}
