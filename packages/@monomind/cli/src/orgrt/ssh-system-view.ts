// packages/@monomind/cli/src/orgrt/ssh-system-view.ts
/**
 * #859: ssh inside the Linux authority mask.
 *
 * The mask's user namespace maps only the role's own uid, so a file of any
 * other user, root included, looks owned by nobody. ssh accepts a config file
 * named by an `Include` only from root or the calling user, and exits with
 * "Bad owner or permissions" on `/etc/ssh/ssh_config.d/…` — so a push role
 * could not push over SSH.
 *
 * The mask therefore binds a copy the role's uid owns over each such file,
 * read-only, which leaves ssh's configuration as the operator's own ssh reads
 * it. Only files ssh accepts outside the mask are copied (root's, not group or
 * world writable), verbatim; any other file stays as it is and ssh keeps
 * refusing it. The copies sit in <monomind home>/runner-inputs (#599), which
 * every confined role gets read-only, so no role can change what another
 * role's ssh reads.
 *
 * Only the system config's include tree is covered, not a root-owned file that
 * only `~/.ssh/config` includes.
 */
import { createHash } from 'node:crypto';
import { globSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { writeRunnerInput } from './runner-inputs.js';

export const SYSTEM_SSH_CONFIG = '/etc/ssh/ssh_config';

/** `Include a b`, `Include=a`: the rest of the line. */
const INCLUDE = /^\s*include(?:\s*=\s*|\s+)(.*)$/gim;

/** The files `config` includes, itself excluded, symlinks resolved. Relative
 *  patterns resolve against its directory, as ssh does for the system config
 *  (where it rejects `~`). Conditional blocks count too: ssh opens and checks
 *  those files as well. */
function includedFiles(config: string): string[] {
  const seen = new Set<string>();
  const visit = (file: string): void => {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return; // missing or unreadable: the same inside the mask as outside
    }
    for (const [, rest] of text.matchAll(INCLUDE)) {
      for (const [word, quoted] of rest.matchAll(/"([^"]*)"|[^\s"]+/g)) {
        if (word.startsWith('#')) break;
        const pattern = quoted ?? word;
        if (pattern.startsWith('~')) continue;
        for (const match of globSync(resolve(dirname(config), pattern))) {
          let real: string;
          try {
            real = realpathSync(match);
          } catch {
            continue; // dangling symlink
          }
          if (seen.has(real)) continue;
          seen.add(real);
          visit(real);
        }
      }
    }
  };
  visit(config);
  return [...seen];
}

/** Write `text` under `dir`, named by its content. Renamed into place, so a
 *  role starting meanwhile never binds a partial file. */
function writeCopy(dir: string, text: Buffer): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${createHash('sha256').update(text).digest('hex').slice(0, 16)}.conf`);
  const partial = `${file}.${process.pid}`;
  writeRunnerInput(partial, text);
  renameSync(partial, file);
  return file;
}

/** bubblewrap arguments that give ssh a view of the system config it accepts. */
export function sshSystemViewArgs(opts: {
  monomindHome: string;
  /** Test seams: the system config, the uid roles run as, and root's uid. */
  config?: string;
  uid?: number;
  rootUid?: number;
}): string[] {
  const uid = opts.uid ?? process.getuid?.();
  const rootUid = opts.rootUid ?? 0;
  if (uid === rootUid) return [];
  const dir = join(opts.monomindHome, 'runner-inputs', 'system-ssh');
  return includedFiles(opts.config ?? SYSTEM_SSH_CONFIG).flatMap((file) => {
    try {
      const s = statSync(file);
      if (!s.isFile() || s.uid !== rootUid || s.mode & 0o022) return [];
      return ['--ro-bind', writeCopy(dir, readFileSync(file)), file];
    } catch {
      return []; // unreadable, or nowhere to keep the copy: ssh refuses it as before
    }
  });
}
