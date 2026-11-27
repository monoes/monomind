// Which projects, besides the served one, the dashboard may act in (`?dir=`):
// those registered on this machine, one file per project under
// ~/.monomind/dashboard-auth/. A dashboard registers the project it serves, and
// control-start.cjs (same layout) the one it pairs with a running dashboard.
// data/known-projects.json is only the list of projects the dashboard shows.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { humanAuthDir } from './human-auth.mjs';
import { writeFileAtomic } from './org-hil.mjs';

function recordFile(dir, home) {
  const name = crypto.createHash('sha256').update(dir).digest('hex');
  return path.join(humanAuthDir(home), 'trusted-projects', name);
}

/** Record `projectDir`; the home directory and a filesystem root are no project. */
export function trustProjectDir(projectDir, home = os.homedir()) {
  const dir = path.resolve(projectDir);
  if (dir === path.resolve(home) || dir === path.parse(dir).root) return false;
  try {
    const file = recordFile(dir, home);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileAtomic(file, dir, fs); // this module owns the store
    return true;
  } catch (_) {
    return false;
  }
}

export function isTrustedProjectDir(projectDir, home = os.homedir()) {
  const dir = path.resolve(projectDir);
  try {
    return fs.readFileSync(recordFile(dir, home), 'utf8') === dir;
  } catch (_) {
    return false;
  }
}
