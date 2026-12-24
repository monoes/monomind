/**
 * `init upgrade --add-missing` over installed skills, agents and commands:
 * a file holding what monomind recorded or some release shipped is replaced
 * with this release's; a file the user edited or wrote is kept, with the new
 * version beside it, and reported with the reason.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isCommandDoc, isDeprecatedAgent } from './asset-maps.js';
import { FileGuard } from './file-guard.js';
import { listFilesRecursive } from './fs-helpers.js';
import { isShippedAsset } from './helper-ownership.js';
import { readInitManifest } from './init-manifest.js';
import { type AssetPack, packEntries } from './packs.js';
import { findSourceDir } from './shared.js';
import { skillSourceRoot } from './skill-source.js';

export interface KeptAsset {
  /** Project-relative path. */
  path: string;
  why: string;
}

export interface AssetRefresh {
  /** Files replaced or added inside an installed entry. */
  refreshed: string[];
  kept: KeptAsset[];
  /** Every installed file compared with this release. */
  examined: Set<string>;
}

const KINDS = ['skills', 'commands', 'agents'] as const;
type Kind = (typeof KINDS)[number];

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

/** Whether the installed agent differs from what monomind recorded or shipped:
 *  false when there is no record, so older installs still get new metadata. */
export function editedAgentCheck(targetDir: string): (rel: string, content: string) => boolean {
  const recorded = readInitManifest(targetDir)?.files ?? {};
  return (rel, content) => {
    const key = `.claude/agents/${rel.split(path.sep).join('/')}`;
    const data = Buffer.from(content);
    return !!recorded[key] && recorded[key] !== sha256(data) && !isShippedAsset(key, data);
  };
}

/** Source files of one pack entry (a file or a directory), relative to the
 *  kind's source dir, without those init never installs. */
function entryFiles(kind: Kind, sourceDir: string, entry: string): string[] {
  const source = path.join(sourceDir, entry);
  if (!fs.existsSync(source)) return [];
  const files = fs.statSync(source).isDirectory()
    ? [...listFilesRecursive(source)].map((f) => path.join(entry, f))
    : [entry];
  return files.filter((rel) => {
    if (path.basename(rel).startsWith('._')) return false;
    if (kind === 'agents') return !isDeprecatedAgent(path.join(sourceDir, rel));
    return kind !== 'commands' || !isCommandDoc(rel);
  });
}

export function refreshInstalledAssets(
  targetDir: string,
  packs: readonly AssetPack[],
): AssetRefresh {
  const report: AssetRefresh = { refreshed: [], kept: [], examined: new Set() };
  const guard = new FileGuard(targetDir, { replaceUnrecorded: false });
  const recorded = readInitManifest(targetDir)?.files ?? {};

  /** Bring one installed tree of one entry (the `.claude` one, or a skill mirror) up to date. */
  const refreshEntry = (root: string, sourceDir: string, files: string[]): void => {
    const targets = files.map((file) => {
      const rel = `${root}/${file.split(path.sep).join('/')}`;
      return { from: path.join(sourceDir, file), to: path.join(targetDir, rel), rel };
    });
    // A directory the user made under a shipped name holds nothing of ours.
    const installedByUs = targets.some(({ from, to, rel }) => {
      if (!fs.existsSync(to)) return false;
      if (recorded[rel]) return true;
      const disk = fs.readFileSync(to);
      return disk.equals(fs.readFileSync(from)) || isShippedAsset(rel, disk);
    });
    for (const { from, to, rel } of targets) {
      report.examined.add(rel);
      const next = fs.readFileSync(from);
      if (!fs.existsSync(to)) {
        // Recorded and gone: the user deleted it.
        if (installedByUs && !recorded[rel] && guard.copyFile(from, to) === 'written') {
          report.refreshed.push(rel);
        }
        continue;
      }
      if (fs.readFileSync(to).equals(next)) continue;
      // An edit of a file this release did not change: nothing newer to offer.
      if (recorded[rel] === sha256(next)) continue;
      if (guard.copyFile(from, to) === 'written') report.refreshed.push(rel);
      else {
        const why = recorded[rel]
          ? 'edited since monomind installed it'
          : 'not a version monomind shipped (yours, or edited)';
        report.kept.push({ path: rel, why });
      }
    }
  };

  for (const kind of KINDS) {
    const sourceDir = findSourceDir(kind);
    if (!sourceDir) continue;
    const roots = [`.claude/${kind}`];
    // Skill mirrors only where the project already has that platform's copy.
    if (kind === 'skills') roots.push('.gemini/skills', '.agents/skills');
    for (const entry of packEntries(packs, kind)) {
      const root = kind === 'skills' ? skillSourceRoot(sourceDir, entry) : sourceDir;
      const files = entryFiles(kind, root, entry);
      for (const installed of roots) {
        // Whole missing entries are `--add-missing`'s own step.
        if (fs.existsSync(path.join(targetDir, installed, entry))) {
          refreshEntry(installed, root, files);
        }
      }
    }
  }
  guard.flush();
  return report;
}
