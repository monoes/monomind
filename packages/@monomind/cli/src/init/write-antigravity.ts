/**
 * Antigravity (agy) / Gemini integration file writers.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { backup } from '../platform-adapters/mutation.js';
import { type FileGuard, guardFor } from './file-guard.js';
import { atomicWriteFile } from './fs-helpers.js';
import {
  generateGeminiMd,
  generateGeminiRulesMd,
  generateStatuslineSh,
} from './geminimd-generator.js';
import { readGeneratedBlock } from './managed-block.js';
import { contentHash } from './retired-files.js';
import { findSourceHelpersDir, GENERATED_HELPERS, MAX_EXEC_FILE_BYTES } from './shared.js';
import type { InitOptions, InitResult } from './types.js';

/** SHA-256 (first 16 hex chars, LF-normalized) of every legacy `.gemini/rules/monomind.md` shipped by prior releases. */
const LEGACY_GEMINI_RULES_HASHES = new Set([
  '1171a3d5e7cd4ac3',
  '6ec84061e2f574be',
  'b9f7c0bdb7cf3fd1',
  '2c3e4a8ea959aa1b',
  '0f5d9b7dda372e9d',
  '08c57a8f2a6efb9b',
]);

/**
 * Write Antigravity (agy) integration files:
 *   GEMINI.md                       — agent instructions read by agy
 *   .agents/rules/monomind.md       — workspace rules discovered by agy (with YAML frontmatter)
 *   .gemini/helpers/statusline.sh   — shell wrapper for the agy status bar
 *   .gemini/helpers/*               — helper tree it runs, if writeHelpers did not copy it
 *   .agents/hooks.json              — mesh inbox hook (agy's PreInvocation), when the helper is there
 *
 * Antigravity CLI reads `statusLine` from user-level `~/.gemini/antigravity-cli/settings.json`,
 * not project `.gemini/settings.json` (which belongs to Gemini CLI). Project init never mutates
 * `~/.gemini/antigravity-cli/settings.json` and no longer writes project `.gemini/settings.json`.
 */
export async function writeGeminiFiles(
  targetDir: string,
  options: InitOptions,
  result: InitResult,
): Promise<void> {
  const guard = guardFor(targetDir, options, result);

  // GEMINI.md — monomind's body lives in a managed block, like CLAUDE.md, so
  // --force refreshes that block and keeps the project's own text around it.
  const geminiMdPath = path.join(targetDir, 'GEMINI.md');
  const geminiMdExists = fs.existsSync(geminiMdPath);
  const geminiMd =
    !geminiMdExists || options.force
      ? guard.mergeBlock(
          geminiMdPath,
          geminiMdExists ? fs.readFileSync(geminiMdPath, 'utf-8') : '',
          'gemini-md',
          generateGeminiMd(options),
        )
      : null;
  if (geminiMd !== null) {
    atomicWriteFile(geminiMdPath, geminiMd);
    result.created.files.push('GEMINI.md');
  } else {
    result.skipped.push('GEMINI.md');
  }

  // .agents/rules/monomind.md — Antigravity discovers workspace rules under
  // `.agents/rules/*.md` (requiring YAML frontmatter with `trigger`), not `.gemini/rules/`.
  const agyRulesDir = path.join(targetDir, '.agents', 'rules');
  fs.mkdirSync(agyRulesDir, { recursive: true });
  const rulesPath = path.join(agyRulesDir, 'monomind.md');
  if (!fs.existsSync(rulesPath) || options.force) {
    if (guard.write(rulesPath, generateGeminiRulesMd(options)) !== 'kept') {
      result.created.files.push('.agents/rules/monomind.md');
    }
  } else {
    result.skipped.push('.agents/rules/monomind.md');
  }

  // .gemini/helpers/statusline.sh
  const geminiHelpersDir = path.join(targetDir, '.gemini', 'helpers');
  fs.mkdirSync(geminiHelpersDir, { recursive: true });

  // statusline.sh runs .gemini/helpers/statusline.cjs (which requires
  // ./utils/). writeHelpers mirrors the helper tree here when the helpers
  // component is on; when it is off (e.g. `--target antigravity` alone), copy
  // the same tree here so the status bar works — into .gemini/helpers only,
  // so no Claude helpers or hooks are installed.
  const sourceHelpersDir = findSourceHelpersDir(options.sourceBaseDir);
  if (!options.components.helpers && sourceHelpersDir) {
    // Without --force only missing files are copied; with it, a file the user
    // edited is still kept (file-guard.ts).
    guard.copyDir(sourceHelpersDir, geminiHelpersDir, (src) => {
      if (GENERATED_HELPERS.has(path.basename(src))) return true;
      const dest = path.join(geminiHelpersDir, path.relative(sourceHelpersDir, src));
      return !options.force && fs.existsSync(dest) && !fs.statSync(src).isDirectory();
    });
    result.created.files.push('.gemini/helpers/ (helper tree for the status bar)');
  }
  const statuslineShPath = path.join(geminiHelpersDir, 'statusline.sh');
  if (!fs.existsSync(statuslineShPath) || options.force) {
    if (guard.write(statuslineShPath, generateStatuslineSh()) !== 'kept') {
      try {
        fs.chmodSync(statuslineShPath, 0o755);
      } catch {
        /* ignore on Windows */
      }
      result.created.files.push('.gemini/helpers/statusline.sh');
    }
  } else {
    result.skipped.push('.gemini/helpers/statusline.sh');
  }

  writeAgyMeshHook(targetDir, result);

  // Project init is project-scoped. User-level Antigravity settings belong to
  // the explicit `platforms install --scope user --yes` lifecycle, where the
  // requested scope and consent are both recorded. In particular, do not
  // mutate an existing ~/.gemini/antigravity-cli installation merely because
  // this project selected Antigravity.
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** True only for the exact statusLine block earlier init versions wrote into `.gemini/settings.json`. */
function isLegacyMonomindStatusLine(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (value.command !== '.gemini/helpers/statusline.sh') return false;
  const keys = Object.keys(value);
  if (!keys.every((k) => k === 'type' || k === 'command')) return false;
  return value.type === undefined || value.type === 'command';
}

function removeIfEmptyDir(dir: string): void {
  try {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch {
    /* ignore */
  }
}

/**
 * `init upgrade` repair for Antigravity files written by older releases:
 *  - Migrates unmodified `.gemini/rules/monomind.md` to `.agents/rules/monomind.md`
 *    (leaving user-edited files alone with a warning).
 *  - Removes only monomind's legacy `statusLine` entry from project `.gemini/settings.json`
 *    (keeping user keys and custom statusLine entries untouched).
 *  - Refreshes `GEMINI.md`'s managed `gemini-md` block without touching user prose.
 * Returns labels describing each repair made.
 */
export function repairAntigravityFiles(
  targetDir: string,
  options: InitOptions,
  guard: FileGuard,
): string[] {
  const updated: string[] = [];

  // 1. Legacy .gemini/rules/monomind.md -> .agents/rules/monomind.md
  const legacyRulesPath = path.join(targetDir, '.gemini', 'rules', 'monomind.md');
  const newRulesPath = path.join(targetDir, '.agents', 'rules', 'monomind.md');
  if (
    fs.existsSync(legacyRulesPath) &&
    fs.statSync(legacyRulesPath).isFile() &&
    fs.statSync(legacyRulesPath).size <= MAX_EXEC_FILE_BYTES
  ) {
    const diskText = fs.readFileSync(legacyRulesPath, 'utf-8');
    const unmodified =
      guard.owns(legacyRulesPath) || LEGACY_GEMINI_RULES_HASHES.has(contentHash(diskText));
    if (unmodified) {
      backup(legacyRulesPath, targetDir, false, guard.backupDir);
      guard.write(newRulesPath, generateGeminiRulesMd(options));
      fs.unlinkSync(legacyRulesPath);
      removeIfEmptyDir(path.dirname(legacyRulesPath));
      removeIfEmptyDir(path.join(targetDir, '.gemini'));
      updated.push('.gemini/rules/monomind.md -> .agents/rules/monomind.md');
    } else {
      const existed = fs.existsSync(newRulesPath);
      const pointerContent =
        `${generateGeminiRulesMd(options).trimEnd()}\n\n` +
        '> Note: your edited `.gemini/rules/monomind.md` was kept; move any custom rules you want Antigravity to load into `.agents/rules/`.\n';
      if (guard.write(newRulesPath, pointerContent) === 'written') {
        updated.push('.agents/rules/monomind.md');
      }
      if (!existed) {
        guard.warnings.push(
          '.gemini/rules/monomind.md was edited, so it was kept; wrote .agents/rules/monomind.md with a pointer to it. Move custom rules you want Antigravity to load into .agents/rules/*.md.',
        );
      }
    }
  } else if (fs.existsSync(newRulesPath) && fs.statSync(newRulesPath).isFile()) {
    if (guard.write(newRulesPath, generateGeminiRulesMd(options)) === 'written') {
      updated.push('.agents/rules/monomind.md');
    }
  }

  // 2. Legacy monomind statusLine in project .gemini/settings.json
  const geminiSettingsPath = path.join(targetDir, '.gemini', 'settings.json');
  if (
    fs.existsSync(geminiSettingsPath) &&
    fs.statSync(geminiSettingsPath).isFile() &&
    fs.statSync(geminiSettingsPath).size <= MAX_EXEC_FILE_BYTES
  ) {
    try {
      const parsed = JSON.parse(fs.readFileSync(geminiSettingsPath, 'utf-8'));
      if (isPlainObject(parsed) && isLegacyMonomindStatusLine(parsed.statusLine)) {
        backup(geminiSettingsPath, targetDir, false, guard.backupDir);
        delete parsed.statusLine;
        if (Object.keys(parsed).length === 0) {
          fs.unlinkSync(geminiSettingsPath);
          removeIfEmptyDir(path.join(targetDir, '.gemini'));
          updated.push('.gemini/settings.json (removed monomind-only statusLine)');
        } else {
          atomicWriteFile(geminiSettingsPath, `${JSON.stringify(parsed, null, 2)}\n`);
          updated.push('.gemini/settings.json (removed legacy statusLine; kept user entries)');
        }
      }
    } catch {
      /* unparseable user file: leave untouched */
    }
  }

  // 3. Refresh GEMINI.md managed block (if this project has one)
  const geminiMdPath = path.join(targetDir, 'GEMINI.md');
  if (
    fs.existsSync(geminiMdPath) &&
    fs.statSync(geminiMdPath).isFile() &&
    fs.statSync(geminiMdPath).size <= MAX_EXEC_FILE_BYTES
  ) {
    const before = fs.readFileSync(geminiMdPath, 'utf-8');
    const hasManagedOrLegacy =
      readGeneratedBlock(before, 'gemini-md') !== null ||
      /^# Monomind for Antigravity \(agy\) — v\S+/m.test(before);
    if (hasManagedOrLegacy) {
      const next = guard.mergeBlock(geminiMdPath, before, 'gemini-md', generateGeminiMd(options));
      if (next !== null && next !== before) {
        atomicWriteFile(geminiMdPath, next);
        updated.push('GEMINI.md');
      }
    }
  }

  return updated;
}

/**
 * agy runs `.agents/hooks.json` hooks from that directory, before every model call; a hook's
 * `injectSteps` ephemeral message reaches the model for that turn. Merged into any existing file
 * under its own name; skipped when the mesh helper was not installed.
 */
function writeAgyMeshHook(targetDir: string, result: InitResult): void {
  if (!fs.existsSync(path.join(targetDir, '.gemini', 'helpers', 'mesh-inbox.cjs'))) return;
  const hooksPath = path.join(targetDir, '.agents', 'hooks.json');
  try {
    const existing: Record<string, unknown> =
      fs.existsSync(hooksPath) && fs.statSync(hooksPath).size <= MAX_EXEC_FILE_BYTES
        ? JSON.parse(fs.readFileSync(hooksPath, 'utf-8'))
        : {};
    if (existing['monomind-mesh']) {
      result.skipped.push('.agents/hooks.json (mesh hook already configured)');
      return;
    }
    existing['monomind-mesh'] = {
      PreInvocation: [
        {
          type: 'command',
          command: 'node ../.gemini/helpers/mesh-inbox.cjs --host agy',
          timeout: 5,
        },
      ],
    };
    fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
    atomicWriteFile(hooksPath, `${JSON.stringify(existing, null, 2)}\n`);
    result.created.files.push('.agents/hooks.json (mesh inbox hook)');
  } catch (e) {
    result.errors.push(
      `writeGeminiFiles: failed to write .agents/hooks.json: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
