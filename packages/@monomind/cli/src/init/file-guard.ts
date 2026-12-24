/**
 * Edit-preserving writes for what init ships into a project.
 *
 * Files (skills, agents, commands, helpers), keyed by project-relative path
 * against the sha256 recorded in `.monomind/init-manifest.json` `files`:
 *  - missing, or already identical to the new content: written / left;
 *  - exactly what monomind left there last time: an untouched install, so it
 *    is replaced with the new version;
 *  - different from what monomind left: the user edited it. It is kept, the
 *    new version is written beside it as `<file>.monomind-new`, and the run
 *    reports it. `--force` does not change this;
 *  - never recorded (installed before hashes existed): provenance unknown. A
 *    file that matches the new version once ownership-marker lines and blank
 *    lines are ignored is adopted. Otherwise it is kept like an edit, unless
 *    the caller replaces unrecorded files (`init --force` and `init upgrade`),
 *    in which case it is first copied to the run's backup directory
 *    `.monomind/backups/<run>/`.
 *  - helpers (#911): content some release shipped is replaced whatever is
 *    recorded, and a helper that is neither that nor recorded is the user's:
 *    it is kept, even by `--force` and `upgrade`. Content some release shipped
 *    as an agent, command or skill is replaced the same way.
 * Hashes are taken at the end of the run (`finalize`), because platform
 * adapters and doctor rewrite some of these files after they are copied.
 *
 * Managed blocks (CLAUDE.md, AGENTS.md, GEMINI.md, shared_instructions.md),
 * keyed `<file>#<marker>` in `blocks`: a block whose body differs from what
 * monomind last wrote is left alone with a warning — or, under `--force`,
 * backed up and replaced, and the run says so.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { withoutSkillOwnership } from '../platform-adapters/merge.js';
import { backup } from '../platform-adapters/mutation.js';
import type { ManagedBlockForm } from '../platform-adapters/types.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import { CopyStamps } from './copy-stamps.js';
import { atomicWriteFile } from './fs-helpers.js';
import { helperName, isShippedAsset, isShippedHelper } from './helper-ownership.js';
import { readInitManifest, recordManifestHashes } from './init-manifest.js';
import { mergeGeneratedBlock, readGeneratedBlock } from './managed-block.js';
import type { InitResult } from './types.js';

export const NEW_VERSION_SUFFIX = '.monomind-new';
/** Backup directories kept by pruneBackups (retirement ones are never pruned). */
export const BACKUPS_KEPT = 5;

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/** Text with every whitespace run collapsed, for comparing block bodies. */
const squashSpace = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** Content with ownership-marker lines and blank lines removed (and the
 *  per-platform duplicate skill blocks 2.16.0 wrote), for adopting an
 *  unrecorded file that differs from the shipped one only by those. */
const withoutMarkers = (text: string): string =>
  withoutSkillOwnership(text)
    .split(/\r?\n/)
    .filter(
      (line) => line.trim() !== '' && !/^\s*(?:#|\/\/|<!--)\s*monomind:(?:start|end)\s/.test(line),
    )
    .join('\n');

export interface FileGuardOptions {
  /** Replace a differing file that has no recorded hash (after backing it up). */
  replaceUnrecorded: boolean;
  /** `--force`: replace an edited managed block (after backing it up). */
  force?: boolean;
  /** `--if-missing`: never write over a file that already exists, no matter
   *  its content — no `.monomind-new`, no adoption, no merge. Every such
   *  path is recorded in `skippedExisting` instead of `kept`. */
  ifMissing?: boolean;
}

/**
 * Files init creates or merges into without going through `write()`. When init
 * itself created one (absent at the start of the run), or merged into an
 * untouched copy of its own earlier output, `finalize` records its hash, so
 * `cleanup` can prove an unedited one is ours and remove it whole instead of
 * leaving a shell behind. A file that predates init is never recorded.
 */
export const MERGE_TARGETS: readonly string[] = [
  '.claude/settings.json',
  '.claude/helpers/skill-registry.json',
  '.gemini/settings.json',
  '.codex/config.toml',
  '.agents/hooks.json',
  '.github/hooks/monomind-mesh.cjs',
  '.github/hooks/monomind-mesh.json',
  '.pi/extensions/monomind-mesh.ts',
  '.kilo/plugin/monomind-mesh.js',
  '.mcp.json',
  '.kimi-code/mcp.json',
  'opencode.json',
  '.gitignore',
];

export type GuardOutcome = 'written' | 'unchanged' | 'kept';

export class FileGuard {
  /** Project-relative paths kept because the user edited them. */
  readonly kept: string[] = [];
  /** Project-relative paths left alone under `--if-missing` because they
   *  already existed — reported in the run's `skipped`, not `kept`. */
  readonly skippedExisting: string[] = [];
  /** Files `guardBlock` has already merged a block into THIS run — lets a
   *  second block writer (e.g. a platform adapter, after `writeClaudeMd`
   *  just created CLAUDE.md fresh) keep adding to a file this same run
   *  created, while `--if-missing` still blocks one that predates the run. */
  private readonly blockWrittenFiles = new Set<string>();
  /** Messages the run must show the user. */
  readonly warnings: string[] = [];
  readonly backupDir: string;
  private readonly files: Record<string, string>;
  private readonly blocks: Record<string, string>;
  private readonly touched = new Set<string>();
  private readonly stamps: CopyStamps;
  /** sha256 of each merge target at construction, or null when it was absent. */
  private readonly preMerge = new Map<string, string | null>();

  constructor(
    readonly targetDir: string,
    private readonly options: FileGuardOptions,
  ) {
    const manifest = readInitManifest(targetDir);
    this.files = { ...(manifest?.files ?? {}) };
    this.blocks = { ...(manifest?.blocks ?? {}) };
    this.stamps = new CopyStamps(targetDir);
    this.backupDir = path.join(monomindDir(targetDir), 'backups', `${Date.now()}-${process.pid}`);
    for (const rel of MERGE_TARGETS) {
      try {
        this.preMerge.set(rel, sha256(fs.readFileSync(path.join(targetDir, rel))));
      } catch {
        this.preMerge.set(rel, null);
      }
    }
  }

  private rel(file: string): string {
    return path.relative(this.targetDir, file).split(path.sep).join('/');
  }

  /** Absolute paths of the files kept this run, for installs that must skip them. */
  keptPaths(): Set<string> {
    return new Set(this.kept.map((rel) => path.join(this.targetDir, rel)));
  }

  private backup(file: string): string {
    const copy = backup(file, this.targetDir, false, this.backupDir);
    return copy ? this.rel(copy) : this.rel(this.backupDir);
  }

  /** Write `content` to `dest` unless that would overwrite a user edit. */
  write(dest: string, content: string | Buffer, mode?: number): GuardOutcome {
    const rel = this.rel(dest);
    if (this.options.ifMissing && fs.existsSync(dest)) {
      if (!this.skippedExisting.includes(rel)) this.skippedExisting.push(rel);
      return 'kept';
    }
    const next = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const newVersion = `${dest}${NEW_VERSION_SUFFIX}`;
    let outcome: GuardOutcome = 'written';
    if (fs.existsSync(dest)) {
      const disk = fs.readFileSync(dest);
      if (disk.equals(next)) outcome = 'unchanged';
      else if (!this.replaceable(rel, disk, next, dest)) {
        atomicWriteFile(newVersion, next);
        if (!this.kept.includes(rel)) this.kept.push(rel);
        return 'kept';
      }
    }
    if (outcome === 'written') {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      atomicWriteFile(dest, next);
      if (mode !== undefined) fs.chmodSync(dest, mode);
    }
    this.files[rel] = sha256(next);
    this.touched.add(rel);
    if (fs.existsSync(newVersion)) fs.rmSync(newVersion);
    return outcome;
  }

  /** Whether `disk` is what monomind left at `rel`: the recorded content, or
   *  any version some release shipped there. */
  private isOurs(rel: string, disk: Buffer): boolean {
    const helper = helperName(rel);
    if (helper !== null && isShippedHelper(helper, disk)) return true;
    return this.files[rel] === sha256(disk) || isShippedAsset(rel, disk);
  }

  /** `isOurs` for an existing file, for writers that remove rather than write. */
  owns(file: string): boolean {
    return this.isOurs(this.rel(file), fs.readFileSync(file));
  }

  private replaceable(rel: string, disk: Buffer, next: Buffer, dest: string): boolean {
    if (this.isOurs(rel, disk)) return true;
    return this.files[rel] === undefined && this.adoptable(disk, next, dest);
  }

  /** An unrecorded file may be replaced: it is ours modulo markers, or the
   *  caller replaces unrecorded files (never helpers) and a backup was taken
   *  first. */
  private adoptable(disk: Buffer, next: Buffer, dest: string): boolean {
    if (withoutMarkers(disk.toString('utf-8')) === withoutMarkers(next.toString('utf-8')))
      return true;
    if (!this.options.replaceUnrecorded || helperName(this.rel(dest)) !== null) return false;
    this.warnings.push(
      `${this.rel(dest)}: replaced; your previous copy is in ${this.backup(dest)}`,
    );
    return true;
  }

  /** Record the hash of a file a writer just wrote without the guard (the
   *  converted .opencode/.kimi-code mirrors), so `cleanup` can prove it is
   *  an untouched install. Hashed at `finalize`, like everything else. */
  record(file: string): void {
    this.touched.add(this.rel(file));
  }

  copyFile(src: string, dest: string): GuardOutcome {
    return this.write(dest, fs.readFileSync(src), fs.statSync(src).mode & 0o777);
  }

  /** copyDirRecursive through the guard. Returns whether any file inside was
   *  actually written (new or changed) — false when every file already
   *  existed and matched (or, under `--if-missing`, simply already existed).
   *  `skip` leaves out any source file or directory it returns true for. */
  copyDir(src: string, dest: string, skip?: (srcPath: string) => boolean): boolean {
    // A directory unchanged on both sides since a copy that kept nothing back
    // has nothing to write or report: leave it unread. `--force` and
    // `--if-missing` always walk it, as does a copy with a `skip` filter.
    const stampable = !skip && !this.options.replaceUnrecorded && !this.options.ifMissing;
    const key = this.rel(dest);
    if (stampable && this.stamps.matches(key, src, dest)) return false;
    const keptBefore = this.kept.length;
    const changed = this.copyEntries(src, dest, skip);
    if (stampable && this.kept.length === keptBefore) this.stamps.remember(key, src, dest);
    else this.stamps.forget(key);
    return changed;
  }

  private copyEntries(src: string, dest: string, skip?: (srcPath: string) => boolean): boolean {
    let changed = false;
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      // Skip exFAT/macOS AppleDouble junk files (e.g. "._foo.js").
      if (entry.name.startsWith('._')) continue;
      const from = path.join(src, entry.name);
      const to = path.join(dest, entry.name);
      if (skip?.(from)) continue;
      if (entry.isDirectory()) {
        if (this.copyEntries(from, to, skip)) changed = true;
      } else if (this.copyFile(from, to) === 'written') {
        changed = true;
      }
    }
    return changed;
  }

  /**
   * The content to write for `file` with `generated` merged into its
   * `marker` block, or null when the block was edited and must be kept.
   */
  mergeBlock(file: string, existing: string, marker: string, generated: string): string | null {
    return this.guardBlock(file, existing, marker, generated, {
      label: `monomind-block:${marker}`,
      read: (text) => readGeneratedBlock(text, marker),
      merge: (text) => mergeGeneratedBlock(text, marker, generated),
    });
  }

  /**
   * mergeBlock for a block of any delimiter form (platform adapters write
   * `monomind:start <marker>` blocks), keyed and recorded the same way.
   */
  guardBlock(
    file: string,
    existing: string,
    marker: string,
    generated: string,
    form: ManagedBlockForm,
  ): string | null {
    const rel = this.rel(file);
    if (this.options.ifMissing && fs.existsSync(file) && !this.blockWrittenFiles.has(rel)) {
      if (!this.skippedExisting.includes(rel)) this.skippedExisting.push(rel);
      return null;
    }
    const key = `${rel}#${marker}`;
    const body = form.read(existing);
    const recorded = this.blocks[key];
    if (body !== null && recorded && sha256(body) !== recorded) {
      if (!this.options.force) {
        this.warnings.push(
          `${this.rel(file)}: text inside the ${form.label} markers was edited — left as is. ` +
            'Move your text outside the markers; `init --force` replaces the block (with a backup).',
        );
        return null;
      }
      this.warnings.push(
        `${this.rel(file)}: edited ${form.label} replaced (--force); previous file in ${this.backup(file)}`,
      );
    } else if (body !== null && !recorded && squashSpace(body) !== squashSpace(generated)) {
      // Written before block hashes existed: it may hold edits, so keep a copy.
      this.warnings.push(
        `${this.rel(file)}: ${form.label} differed from the generated text and was refreshed; previous file in ${this.backup(file)}`,
      );
    }
    const merged = form.merge(existing);
    this.blocks[key] = sha256(form.read(merged) ?? '');
    recordManifestHashes(this.targetDir, 'blocks', this.blocks);
    this.blockWrittenFiles.add(rel);
    return merged;
  }

  /**
   * Remove a retired managed block using the same edit-preservation rules as
   * `guardBlock`: if the block was edited since its recorded hash, keep it
   * with a warning (or back up and remove under `--force`); if unrecorded and
   * differing from every expected generated body, back up first. Returns null
   * when the block was kept.
   */
  removeBlock(
    file: string,
    existing: string,
    marker: string,
    expectedBodies: readonly string[],
    remove: (text: string) => string,
  ): string | null {
    const rel = this.rel(file);
    const body = readGeneratedBlock(existing, marker);
    if (body === null) return existing;
    const key = `${rel}#${marker}`;
    const recorded = this.blocks[key];
    const label = `monomind-block:${marker}`;
    // Nothing to lose in an empty block (an earlier upgrade emptied some).
    const empty = body.trim() === '';
    if (!empty && recorded && sha256(body) !== recorded) {
      if (!this.options.force) {
        this.warnings.push(
          `${rel}: text inside the ${label} markers was edited — left as is. ` +
            'Move your text outside the markers; `init --force` replaces the block (with a backup).',
        );
        return null;
      }
      this.warnings.push(
        `${rel}: edited ${label} removed (--force); previous file in ${this.backup(file)}`,
      );
    } else if (
      !empty &&
      !recorded &&
      !expectedBodies.some((exp) => squashSpace(body) === squashSpace(exp))
    ) {
      this.warnings.push(
        `${rel}: ${label} differed from the generated text and was removed; previous file in ${this.backup(file)}`,
      );
    }
    const next = remove(existing);
    delete this.blocks[key];
    recordManifestHashes(this.targetDir, 'blocks', this.blocks);
    return next;
  }

  /** Record hashes for what was written; call once every writer has run. */
  finalize(): void {
    for (const [rel, before] of this.preMerge) {
      if (before === null || before === this.files[rel]) this.touched.add(rel);
    }
    // Keep what another guard recorded meanwhile (doctor's, during init).
    Object.assign(this.files, readInitManifest(this.targetDir)?.files);
    for (const rel of this.touched) {
      const file = path.join(this.targetDir, rel);
      if (fs.existsSync(file)) this.files[rel] = sha256(fs.readFileSync(file));
    }
    recordManifestHashes(this.targetDir, 'files', this.files);
    this.stamps.flush();
  }

  /** Persist hashes now (a writer called outside a full run has no finalize). */
  flush(): void {
    recordManifestHashes(this.targetDir, 'files', this.files);
    this.stamps.flush();
  }
}

const guards = new WeakMap<InitResult, FileGuard>();

/** The run's guard, created on first use. */
export function guardFor(
  targetDir: string,
  options: { force?: boolean; preserveEdits?: boolean; ifMissing?: boolean },
  result: InitResult,
): FileGuard {
  let guard = guards.get(result);
  if (!guard) {
    guard = new FileGuard(targetDir, {
      replaceUnrecorded: options.force === true,
      force: options.force === true && options.preserveEdits !== true,
      ifMissing: options.ifMissing === true,
    });
    guards.set(result, guard);
  }
  return guard;
}

/** Record the run's hashes and move its kept files and warnings into `result`. */
export function finalizeGuard(result: InitResult): void {
  const guard = guards.get(result);
  if (!guard) return;
  guard.finalize();
  result.kept = [...guard.kept];
  result.warnings = [...(result.warnings ?? []), ...guard.warnings];
  if (guard.skippedExisting.length) {
    result.skipped = [...result.skipped, ...guard.skippedExisting];
  }
}

/** Re-record the hashes after a step that ran once the run had finalized (the deferred doctor pass). */
export function rehashGuard(result: InitResult): void {
  guards.get(result)?.finalize();
}

/** The warning a run prints for the files it kept, or '' when there are none. */
export function formatKeptFiles(kept: readonly string[] | undefined): string {
  if (!kept?.length) return '';
  return [
    `Kept ${kept.length} file(s) you edited; the new version of each is beside it as <file>${NEW_VERSION_SUFFIX} — merge what you want, then delete that copy:`,
    ...kept.map((rel) => `  ${rel}`),
  ].join('\n');
}

/**
 * Keep the newest `keep` backup directories. A directory holding retired
 * entries (`retired/`) is never removed: the manifest points at it and it can
 * be the only copy of a user's file.
 */
export function pruneBackups(targetDir: string, keep = BACKUPS_KEPT): string[] {
  const root = path.join(monomindDir(targetDir), 'backups');
  let names: string[];
  try {
    names = fs.readdirSync(root).filter((name) => /^\d+-\d+$/.test(name));
  } catch {
    return [];
  }
  const prunable = names
    .filter((name) => !fs.existsSync(path.join(root, name, 'retired')))
    .sort((a, b) => Number(b.split('-')[0]) - Number(a.split('-')[0]) || b.localeCompare(a));
  const removed = prunable.slice(keep);
  for (const name of removed) fs.rmSync(path.join(root, name), { recursive: true, force: true });
  return removed;
}
