/**
 * #921: whether the planted-path check (planted-paths.ts) moved a file aside,
 * read from the manifests it leaves in the operator dir, which no role can
 * write. It only words a refusal; it never allows anything.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import * as nodePath from 'node:path';
import { defaultOperatorDir } from './broker.js';
import type { PlantFinding } from './planted-paths.js';

type Paths = Pick<typeof nodePath, 'relative' | 'isAbsolute' | 'join' | 'sep'>;

/** Where `file` is now if one of `findings` moved it, or a folder above it.
 *  `p` is `path.win32` in the Windows tests: its `relative` ignores case. */
export function movedCopy(
  file: string,
  findings: PlantFinding[],
  p: Paths = nodePath,
): string | undefined {
  for (const f of findings) {
    if (!f.quarantined) continue;
    const rel = p.relative(f.path, file);
    if (rel === '..' || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel)) continue;
    return p.join(f.quarantined, rel);
  }
  return undefined;
}

/** A moved path's parent still exists, and `file` is a real path. */
function realParent(path: string): string {
  try {
    return nodePath.join(realpathSync(nodePath.dirname(path)), nodePath.basename(path));
  } catch {
    return path;
  }
}

const names = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/** The quarantined copy of `file`, if a check moved it at or after `since`
 *  (ms) and it is still there. */
export function quarantinedCopy(
  file: string,
  since: number,
  operatorDir = defaultOperatorDir(),
): string | undefined {
  const base = nodePath.join(operatorDir, 'quarantine');
  for (const project of names(base))
    for (const run of names(nodePath.join(base, project))) {
      const manifest = nodePath.join(base, project, run, 'manifest.json');
      try {
        // File times can trail Date.now() by a clock tick.
        if (statSync(manifest).mtimeMs < since - 1000) continue;
        const findings = JSON.parse(readFileSync(manifest, 'utf8')) as PlantFinding[];
        const copy = movedCopy(
          file,
          findings.map((f) => ({ ...f, path: realParent(f.path) })),
        );
        if (copy && existsSync(copy)) return copy;
      } catch {
        /* no or unreadable manifest: not evidence of a move */
      }
    }
  return undefined;
}
