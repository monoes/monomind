/**
 * Instruction files init fills with its own full managed block. The platform
 * adapter pass writes a short `instructions:<id>` block into the same file, so
 * a Claude project used to get two monomind blocks in CLAUDE.md. Where init's
 * block is there, the adapter's is dropped and the adapter leaves the file
 * alone; where it is not (a CLAUDE.md init kept without --force), the short
 * block is the only one.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  hasManagedMarker,
  mergeManagedBlock,
  readManagedBlock,
  removeManagedMarker,
} from '../platform-adapters/merge.js';
import { backup } from '../platform-adapters/mutation.js';
import { PLATFORM_REGISTRY } from '../platform-adapters/registry.js';
import { platformInstruction } from '../platform-adapters/renderers/instructions.js';
import type { PlatformId } from '../platform-adapters/types.js';
import { generateClaudeMd } from './claudemd-generator.js';
import { guardFor } from './file-guard.js';
import { atomicWriteFile } from './fs-helpers.js';
import { dropLegacyUnmarked, readGeneratedBlock } from './managed-block.js';
import type { InitOptions, InitResult } from './types.js';
import { writeClaudeMd } from './write-claude.js';

/** The init block that stands in for a platform's `instructions:<id>` block. */
export const INIT_INSTRUCTION_BLOCKS: Partial<
  Record<PlatformId, { file: string; marker: string }>
> = {
  claude: { file: 'CLAUDE.md', marker: 'claude-md' },
};

/**
 * The instruction file the adapter pass must leave alone for `platform`, or
 * undefined. A stale adapter block in it is removed first (backed up into
 * `backupDir`), except under --if-missing, which changes no existing file.
 */
export function claimInstructionFile(
  targetDir: string,
  platform: PlatformId,
  options: InitOptions,
  backupDir: string,
  result: InitResult,
): string | undefined {
  const owner = INIT_INSTRUCTION_BLOCKS[platform];
  if (!owner) return undefined;
  const file = path.join(targetDir, owner.file);
  if (!fs.existsSync(file)) return undefined;
  const text = fs.readFileSync(file, 'utf-8');
  if (readGeneratedBlock(text, owner.marker) === null) return undefined;
  const marker = `instructions:${platform}`;
  const without = removeManagedMarker(text, marker).replace(/\n{2,}$/, '\n');
  if (without !== text && !options.ifMissing) {
    backup(file, targetDir, false, backupDir);
    atomicWriteFile(file, without);
    result.updated.push(`${owner.file} (removed the duplicate ${marker} block)`);
  }
  return file;
}

/**
 * `init upgrade`'s CLAUDE.md step: refresh the monomind block the file has,
 * never adding a second. A CLAUDE.md that `init` kept holds only the platform
 * adapter's short block, which is refreshed in place; where init's full block
 * is there, a short one left beside it is removed, as `init` does.
 */
export async function upgradeClaudeMd(
  targetDir: string,
  options: InitOptions,
  result: InitResult,
): Promise<void> {
  const file = path.join(targetDir, 'CLAUDE.md');
  const marker = 'instructions:claude';
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
  const shortOnly =
    hasManagedMarker(text, marker) &&
    readGeneratedBlock(text, 'claude-md') === null &&
    // A full body from before block markers is writeClaudeMd's to replace.
    dropLegacyUnmarked(text, generateClaudeMd(options)) === text;
  if (!shortOnly) {
    await writeClaudeMd(targetDir, options, result);
    claimInstructionFile(
      targetDir,
      'claude',
      options,
      guardFor(targetDir, options, result).backupDir,
      result,
    );
    return;
  }
  const body = platformInstruction(PLATFORM_REGISTRY.claude);
  const merged = guardFor(targetDir, options, result).guardBlock(file, text, marker, body, {
    label: `monomind:start ${marker}`,
    read: (content) => readManagedBlock(content, marker),
    merge: (content) => mergeManagedBlock(content, marker, body, 'html'),
  });
  if (merged !== null && merged !== text) atomicWriteFile(file, merged);
}

/**
 * `init upgrade` for the short `instructions:<id>` blocks the adapter pass wrote
 * into AGENTS.md and GEMINI.md: refresh each in place (it names a monomind
 * version), keeping an edited one. Returns the files changed.
 */
export function refreshInstructionBlocks(
  targetDir: string,
  options: InitOptions,
  result: InitResult,
): string[] {
  const changed: string[] = [];
  for (const name of ['AGENTS.md', 'GEMINI.md']) {
    const file = path.join(targetDir, name);
    if (!fs.existsSync(file)) continue;
    const original = fs.readFileSync(file, 'utf-8');
    let text = original;
    for (const adapter of Object.values(PLATFORM_REGISTRY)) {
      const marker = `instructions:${adapter.id}`;
      if (!hasManagedMarker(text, marker)) continue;
      const body = platformInstruction(adapter);
      text =
        guardFor(targetDir, options, result).guardBlock(file, text, marker, body, {
          label: `monomind:start ${marker}`,
          read: (content) => readManagedBlock(content, marker),
          merge: (content) => mergeManagedBlock(content, marker, body, 'html'),
        }) ?? text;
    }
    if (text === original) continue;
    atomicWriteFile(file, text);
    changed.push(name);
  }
  return changed;
}
